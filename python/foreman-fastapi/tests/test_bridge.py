"""The bridge between the session events and Dovetail (ADR 0026)."""

import json
import threading
import unittest
from datetime import UTC, datetime

from fastapi.testclient import TestClient
from test_dovetail import Wire

from foreman_fastapi import Foreman, Resources
from foreman_fastapi.bridge import Bridge, session_of_room, session_room
from foreman_fastapi.dovetail import DovetailServer

NOW = datetime(2026, 12, 4, 10, 0, 0, tzinfo=UTC)


def _ref(type_, id):
    return {"data": {"type": type_, "id": id}}


class BridgeTest(unittest.TestCase):
    def setUp(self):
        self.refused = []
        self.resources = Resources()
        self.bridge = Bridge(
            resources=self.resources,
            authorize=lambda principal, action, resource: (principal["id"], action, resource) not in self.refused,
            clock=lambda: NOW,
        )
        self.server = DovetailServer(
            authenticate=lambda token: {"id": "u1"} if token == "good" else None, **self.bridge.dovetail_hooks()
        )
        self.bridge.server = self.server
        body = {"data": {"type": "session", "attributes": {"mode": "strict"}}}
        self.session = self.resources.create("session", body)
        self.room = f"session:{self.session['id']}"

    def join(self, room=None):
        wire = Wire()
        connection = self.server.connect(wire)
        connection.receive(json.dumps({"type": "hello", "versions": [1], "token": "good"}))
        wire.take()
        connection.receive(json.dumps({"type": "join", "id": "j1", "room": room or self.room}))
        return connection, wire, wire.take()

    def test_the_room_of_a_session(self):
        self.assertEqual("session:s1", session_room("s1"))
        self.assertEqual("s1", session_of_room("session:s1"))
        self.assertIsNone(session_of_room("session:"))
        self.assertIsNone(session_of_room("note:1"))

    def test_a_client_joins_only_the_room_of_a_session_that_exists_and_that_it_may_join(self):
        self.assertEqual("ack", self.join()[2]["type"])
        self.assertEqual("forbidden", self.join("session:missing")[2]["code"])
        self.assertEqual("forbidden", self.join("note:1")[2]["code"])
        self.refused.append(("u1", "join", {"type": "session", "id": self.session["id"]}))
        self.assertEqual("forbidden", self.join()[2]["code"])

    def test_a_host_can_give_the_other_rooms_to_its_own_hooks(self):
        bridge = Bridge(resources=self.resources, fallback_authorize=lambda user, room, action: room == "note:1")
        self.assertTrue(bridge.authorize_room({"id": "u1"}, "note:1", "join"))
        self.assertFalse(bridge.authorize_room({"id": "u1"}, "note:2", "join"))

    def test_emit_sends_each_event_in_the_feed_of_the_room_with_its_seq(self):
        _, wire, _ = self.join()
        first = self.bridge.emit(self.session["id"], {"type": "token.delta", "turn": "t1", "message": "m1", "text": "Hi"})
        second = self.bridge.emit(self.session["id"], {"type": "notification", "kind": "run-done", "title": "Done"})
        self.assertEqual((0, 1), (first["seq"], second["seq"]))
        self.assertEqual("2026-12-04T10:00:00.000Z", first["at"])
        frame = wire.take()
        self.assertEqual(("feed", self.room), (frame["type"], frame["room"]))
        data = frame["ops"][0]["document"]["data"]
        self.assertEqual(
            ("foreman-event", f"{self.session['id']}:0", first), (data["type"], data["id"], data["attributes"]["event"])
        )
        self.assertEqual(1, wire.take()["ops"][0]["document"]["data"]["attributes"]["event"]["seq"])

    def test_emit_refuses_an_event_that_is_not_valid(self):
        with self.assertRaisesRegex(ValueError, "machine"):
            self.bridge.emit(self.session["id"], {"type": "machine", "machine": "robot"})
        with self.assertRaises(ValueError):
            self.bridge.emit(self.session["id"], {"type": "tool.result", "toolCall": "c1", "ok": True, "result": 1})

    def test_the_bridge_sends_the_changed_resources_of_a_session_to_its_room(self):
        self.bridge.track(self.resources)
        _, wire, _ = self.join()
        turn = self.resources.create(
            "turn",
            {
                "data": {
                    "type": "turn",
                    "attributes": {"author": "user", "authorId": "u1"},
                    "relationships": {"session": _ref("session", self.session["id"])},
                }
            },
        )
        message = self.resources.insert(
            "message", {"attributes": {"role": "user"}, "relationships": {"turn": _ref("turn", turn["id"])}}
        )
        document = wire.take()["ops"][0]["document"]["data"]
        self.assertEqual(("turn", turn["id"], "user"), (document["type"], document["id"], document["attributes"]["author"]))
        self.assertEqual({"session": _ref("session", self.session["id"])}, document["relationships"])
        data = wire.take()["ops"][0]["document"]["data"]
        self.assertEqual(("message", message["id"]), (data["type"], data["id"]))
        self.resources.delete("message", message["id"])
        self.assertEqual({"op": "delete", "ref": {"type": "message", "id": message["id"]}}, wire.take()["ops"][0])
        self.resources.create("tool", {"data": {"type": "tool", "attributes": {"name": "echo"}}})
        self.assertIsNone(wire.take())

    def tool_result(self, **fields):
        event = {
            "v": 1,
            "session": self.session["id"],
            "seq": 0,
            "at": "2026-12-04T10:00:00.000Z",
            "type": "tool.result",
            "toolCall": "c1",
            "ok": True,
            "result": {"lat": 1},
        }
        event.update(fields)
        data = {"type": "foreman-event", "id": "x", "attributes": {"event": event}}
        return {"op": "upsert", "document": {"data": data}}

    def write(self, connection, wire, op):
        connection.receive(json.dumps({"type": "write", "id": "w1", "room": self.room, "op": op}))
        return wire.take()

    def test_a_client_tool_runs_in_the_client_and_the_first_result_wins(self):
        connection, wire, _ = self.join()
        results = []
        call = {"toolCall": "c1", "turn": "t1", "name": "getLocation", "arguments": {}}
        waiter = threading.Thread(
            target=lambda: results.append(self.bridge.request_client_tool(self.session["id"], call, timeout=5))
        )
        waiter.start()
        while self.bridge.pending_tool_calls() != 1 or not wire.frames:
            threading.Event().wait(0.001)
        event = wire.take()["ops"][0]["document"]["data"]["attributes"]["event"]
        self.assertEqual(("tool.call", "c1", "getLocation"), (event["type"], event["toolCall"], event["name"]))
        self.assertEqual("ack", self.write(connection, wire, self.tool_result())["type"])
        waiter.join()
        self.assertEqual([{"ok": True, "result": {"lat": 1}}], results)
        reject = self.write(connection, wire, self.tool_result())
        self.assertEqual(("reject", "w1", 409), (reject["type"], reject["ref"], reject["status"]))

    def test_a_client_tool_that_no_client_runs_ends_with_an_error(self):
        call = {"toolCall": "c2", "turn": "t1", "name": "x", "arguments": {}}
        result = self.bridge.request_client_tool(self.session["id"], call, timeout=0.01)
        self.assertEqual({"ok": False, "error": {"message": "No client ran the tool in time.", "code": "timeout"}}, result)
        self.assertEqual(0, self.bridge.pending_tool_calls())

    def test_the_bridge_refuses_a_write_that_is_not_a_tool_result_of_the_session(self):
        connection, wire, _ = self.join()
        delete = {"op": "delete", "ref": {"type": "foreman-event", "id": "x"}}
        self.assertEqual(422, self.write(connection, wire, delete)["status"])
        other = {"op": "upsert", "document": {"data": {"type": "note", "id": "1"}}}
        self.assertEqual(422, self.write(connection, wire, other)["status"])
        self.assertEqual(422, self.write(connection, wire, self.tool_result(session="other"))["status"])
        self.assertEqual(422, self.write(connection, wire, self.tool_result(ok="yes"))["status"])
        self.refused.append(("u1", "send", {"type": "session", "id": self.session["id"]}))
        self.assertEqual("forbidden", self.write(connection, wire, self.tool_result())["code"])

    def test_on_event_gets_the_events_that_the_bridge_sends_and_gets(self):
        events = []
        self.bridge.on_event(lambda event: events.append(event["type"]))
        self.bridge.emit(self.session["id"], {"type": "error", "code": "x", "message": "y"})
        self.assertEqual(["error"], events)


class ForemanDovetailTest(unittest.TestCase):
    """The Dovetail routes of the Foreman app under /foreman/dovetail."""

    def setUp(self):
        self.foreman = Foreman(authenticate={"conformance": {"id": "u1"}}.get)
        self.client = TestClient(self.foreman.app())
        self.headers = {"authorization": "Bearer conformance", "content-type": "application/vnd.api+json"}
        body = '{"data":{"type":"session","attributes":{"mode":"strict"}}}'
        self.session = self.client.post("/foreman/sessions", content=body, headers=self.headers).json()["data"]["id"]

    def test_a_client_joins_the_room_of_a_session_over_websocket_and_gets_the_changes(self):
        with self.client.websocket_connect("/foreman/dovetail/ws") as socket:
            socket.send_text(json.dumps({"type": "hello", "versions": [1], "token": "conformance"}))
            self.assertEqual({"id": "u1"}, json.loads(socket.receive_text())["user"])
            socket.send_text(json.dumps({"type": "join", "id": "j1", "room": f"session:{self.session}"}))
            self.assertEqual("ack", json.loads(socket.receive_text())["type"])
            body = '{"data":{"type":"session","attributes":{"title":"New"}}}'
            self.client.patch(f"/foreman/sessions/{self.session}", content=body, headers=self.headers)
            data = json.loads(socket.receive_text())["ops"][0]["document"]["data"]
            self.assertEqual(("session", "New"), (data["type"], data["attributes"]["title"]))

    def test_an_agent_turn_with_no_runner_sends_the_fail_event(self):
        agent = self.client.post(
            "/foreman/agents", content='{"data":{"type":"agent","attributes":{"name":"a","kind":"loop"}}}', headers=self.headers
        ).json()["data"]["id"]
        events = []
        self.foreman.bridge.on_event(events.append)
        body = {
            "data": {
                "type": "turn",
                "attributes": {"author": "agent", "authorId": agent},
                "relationships": {"session": _ref("session", self.session)},
            }
        }
        self.client.post("/foreman/turns", content=json.dumps(body), headers=self.headers)
        self.assertEqual([("machine", "fail")], [(e["type"], e["event"]) for e in events])


if __name__ == "__main__":
    unittest.main()
