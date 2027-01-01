"""The notifications of the Dovetail server and the broker between processes."""

import json
import queue
import threading
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_dovetail import Wire, _hello

from foreman_fastapi.dovetail import DovetailServer, MemoryBroker, PostgresBroker, dovetail_routes

ACTOR = {"type": "user", "id": "u2"}
TARGET = {"type": "session", "id": "s1"}


def join(server, room, token="u1"):
    wire = Wire()
    connection = server.connect(wire)
    connection.receive(_hello(token))
    connection.receive(json.dumps({"type": "join", "id": "j1", "room": room}))
    wire.frames.clear()
    return connection, wire


class NotificationsTest(unittest.TestCase):
    def setUp(self):
        self.server = DovetailServer(authenticate=lambda token: {"id": token})

    def test_notify_stores_and_sends_to_the_user_room(self):
        _, wire = join(self.server, "user:u1")
        notification = self.server.notify("u1", verb="mentioned", actor=ACTOR, target=TARGET, attributes={"title": "Hi"})
        self.assertEqual(
            ("notification", "mentioned", "Hi", None),
            (
                notification["type"],
                notification["attributes"]["verb"],
                notification["attributes"]["title"],
                notification["attributes"]["readAt"],
            ),
        )
        frame = wire.take()
        self.assertEqual(("feed", notification), (frame["type"], frame["ops"][0]["document"]["data"]))
        self.assertEqual([notification], self.server.notifications.list("u1")["data"])

    def test_mark_read_archive_and_mark_all_read(self):
        first = self.server.notify("u1", verb="a", actor=ACTOR, target=TARGET)
        self.server.notify("u1", verb="b", actor=ACTOR, target=TARGET)
        self.assertEqual(2, self.server.notifications.unread_count("u1"))
        self.assertIsNotNone(self.server.mark_read("u1", first["id"])["attributes"]["readAt"])
        self.assertEqual(1, self.server.mark_all_read("u1"))
        self.assertEqual(0, self.server.notifications.unread_count("u1"))
        self.server.archive("u1", first["id"])
        self.assertEqual([first["id"]], [n["id"] for n in self.server.notifications.list("u1", filter="archived")["data"]])
        self.assertIsNone(self.server.mark_read("u1", "nope"))

    def test_a_page_is_the_newest_first(self):
        ids = [self.server.notify("u1", verb=str(i), actor=ACTOR, target=TARGET)["id"] for i in range(3)]
        page = self.server.notifications.list("u1", limit=2)
        self.assertEqual((ids[:0:-1], ids[1]), ([n["id"] for n in page["data"]], page["next"]))
        rest = self.server.notifications.list("u1", before=page["next"], limit=2)
        self.assertEqual(([ids[0]], None), ([n["id"] for n in rest["data"]], rest["next"]))

    def test_a_write_to_the_own_room_marks_a_notification_read(self):
        notification = self.server.notify("u1", verb="a", actor=ACTOR, target=TARGET)
        connection, wire = join(self.server, "user:u1")
        data = {
            "type": "notification",
            "id": notification["id"],
            "attributes": {"readAt": "2026-12-04T10:00:00.000Z", "verb": "x"},
        }
        connection.receive(
            json.dumps({"type": "write", "id": "w1", "room": "user:u1", "op": {"op": "upsert", "document": {"data": data}}})
        )
        ack = wire.take()
        self.assertEqual(
            ("ack", "2026-12-04T10:00:00.000Z", "a"),
            (ack["type"], ack["document"]["data"]["attributes"]["readAt"], ack["document"]["data"]["attributes"]["verb"]),
        )

    def test_the_http_routes(self):
        app = FastAPI()
        app.include_router(dovetail_routes(self.server, "/dovetail"))
        client = TestClient(app)
        self.server.notify("u1", verb="a", actor=ACTOR, target=TARGET)
        self.assertEqual(401, client.get("/dovetail/notifications").status_code)
        auth = {"authorization": "Bearer u1"}
        page = client.get("/dovetail/notifications?filter=unread", headers=auth).json()
        self.assertEqual((1, None, 1), (len(page["data"]), page["meta"]["next"], page["meta"]["unread"]))
        self.assertEqual(400, client.get("/dovetail/notifications?filter=nope", headers=auth).status_code)
        self.assertEqual({"meta": {"updated": 1}}, client.post("/dovetail/notifications/read-all", headers=auth).json())


class BrokerTest(unittest.TestCase):
    def test_two_servers_on_one_broker_see_the_feeds_and_the_relays_of_each_other(self):
        broker = MemoryBroker()
        first, second = DovetailServer(broker=broker), DovetailServer(broker=broker)
        _, here = join(first, "note:1")
        _, there = join(second, "note:1")
        first.publish("note:1", {"data": {"type": "note", "id": "1"}})
        self.assertEqual(("feed", "c1"), (here.take()["type"], there.frames[0]["cursor"]))
        self.assertEqual({"type": "note", "id": "1"}, there.take()["ops"][0]["document"]["data"])
        talker, _ = join(second, "note:1")
        talker.receive(json.dumps({"type": "awareness", "room": "note:1", "state": {"x": 1}}))
        self.assertEqual("awareness", here.take()["type"])
        self.assertIsNone(here.take())

    def test_a_join_with_since_gets_the_feed_of_the_other_process(self):
        broker = MemoryBroker()
        first, second = DovetailServer(broker=broker), DovetailServer(broker=broker)
        first.publish("note:1", {"data": {"type": "note", "id": "1"}})
        wire = Wire()
        connection = second.connect(wire)
        connection.receive(_hello())
        connection.receive(json.dumps({"type": "join", "id": "j1", "room": "note:1", "since": "c0"}))
        self.assertEqual(["welcome", "ack", "feed"], [frame["type"] for frame in wire.frames])
        _, ack, feed = wire.frames
        self.assertEqual(("c1", "c1"), (ack["cursor"], feed["cursor"]))
        self.assertEqual({"type": "note", "id": "1"}, feed["ops"][0]["document"]["data"])


class FakeConnection:
    """A connection with the part of the psycopg 3 API that the broker uses."""

    def __init__(self, hub):
        self.hub = hub
        self.queue = queue.Queue()
        self.listening = []

    def execute(self, sql, params=None):
        if sql.startswith("LISTEN"):
            self.listening.append(sql.split('"')[1])
            self.hub.append(self)
        else:
            channel, payload = params
            for connection in list(self.hub):
                if channel in connection.listening:
                    connection.queue.put(type("Notify", (), {"channel": channel, "payload": payload})())

    def notifies(self, timeout=None, stop_after=None):
        try:
            yield self.queue.get(timeout=timeout)
        except queue.Empty:
            return

    def close(self):
        if self in self.hub:
            self.hub.remove(self)


class PostgresBrokerTest(unittest.TestCase):
    def test_listen_and_notify_carry_the_messages_between_processes(self):
        hub = []
        first = DovetailServer(broker=PostgresBroker(lambda: FakeConnection(hub), poll_seconds=0.05))
        second = DovetailServer(broker=PostgresBroker(lambda: FakeConnection(hub), poll_seconds=0.05))
        self.addCleanup(first.close)
        self.addCleanup(second.close)
        got = threading.Event()
        wire = Wire()
        wire.send_text = lambda text: (wire.frames.append(json.loads(text)), got.set())
        connection = second.connect(wire)
        connection.receive(_hello())
        connection.receive(json.dumps({"type": "join", "id": "j1", "room": "note:1"}))
        got.clear()
        wire.frames.clear()
        first.publish("note:1", {"data": {"type": "note", "id": "1"}})
        self.assertTrue(got.wait(5))
        self.assertEqual("feed", wire.frames[0]["type"])

    def broker(self, connections, errors):
        broker = PostgresBroker(lambda: connections.pop(0), poll_seconds=0.02, on_error=errors.append)
        self.addCleanup(broker.close)
        return broker

    def test_a_publish_that_fails_goes_to_on_error_and_the_next_one_connects_again(self):
        hub, errors = [], []
        bad, good, listener = FakeConnection(hub), FakeConnection(hub), FakeConnection(hub)
        closed = []
        bad.execute = lambda *_: exec('raise OSError("payload string too long")')
        bad.close = lambda: closed.append(True)
        listener.execute('LISTEN "foreman_dovetail"')
        server = DovetailServer(broker=self.broker([FakeConnection(hub), bad, good], errors))
        server.publish("note:1", {"data": {"type": "note", "id": "1"}})
        self.assertEqual(["payload string too long"], [str(error) for error in errors])
        self.assertEqual([True], closed)
        self.assertTrue(listener.queue.empty())
        server.publish("note:1", {"data": {"type": "note", "id": "2"}})
        self.assertIn('"id":"2"', listener.queue.get(timeout=5).payload)

    def test_the_listener_connects_again_after_its_connection_is_lost(self):
        hub, errors, got = [], [], queue.Queue()
        lost, second, sender = FakeConnection(hub), FakeConnection(hub), FakeConnection(hub)

        def notifies(timeout=None):
            raise OSError("the connection is closed")

        lost.notifies = notifies
        connections = [lost, second]
        broker = self.broker(connections, errors)
        broker.subscribe(got.put)
        for _ in range(200):
            if second in hub:
                break
            threading.Event().wait(0.01)
        self.assertNotIn(lost, hub)
        sender.execute("SELECT pg_notify(%s, %s)", ("foreman_dovetail", '{"a":1}'))
        self.assertEqual({"a": 1}, got.get(timeout=5))
        self.assertEqual(["the connection is closed"], [str(error) for error in errors])
