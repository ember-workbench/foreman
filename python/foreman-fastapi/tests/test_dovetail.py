"""The small Dovetail server of the package (ADR 0053).

The rules of the Dovetail wire protocol (docs/protocol.md of ember-workbench/dovetail) that the Foreman
session rooms use: hello, ping, join with since, leave, write, the store feed, the doc relay
and awareness. The routes: SSE and WebSocket.
"""

import asyncio
import json
import unittest

import httpx

from fastapi import FastAPI
from fastapi.testclient import TestClient

from foreman_fastapi.dovetail import DovetailServer, dovetail_routes, parse_message


class Wire:
    """A wire in memory: it keeps each frame that the server sends."""

    def __init__(self):
        self.frames = []
        self.closed_with = None

    def send_text(self, text):
        self.frames.append(json.loads(text))

    def close(self, code, reason):
        self.closed_with = (code, reason)

    def take(self):
        return self.frames.pop(0) if self.frames else None


def _hello(token="u1"):
    return json.dumps({"type": "hello", "versions": [1], "token": token})


class ParseTest(unittest.TestCase):
    def error(self, frame, **limits):
        result = parse_message(frame if isinstance(frame, str) else json.dumps(frame), limits or None)
        self.assertFalse(result["ok"])
        return result["error"]

    def test_good_messages(self):
        for message in (
            {"type": "hello", "versions": [1], "token": "t", "client": {"name": "x", "version": "1"}},
            {"type": "ping", "id": "p"},
            {"type": "join", "id": "j", "room": "r", "since": "c3"},
            {"type": "leave", "id": "l", "room": "r"},
            {"type": "write", "id": "w", "room": "r", "op": {"op": "delete", "ref": {"type": "n", "id": "1"}}},
            {
                "type": "write",
                "id": "w",
                "room": "r",
                "op": {"op": "upsert", "document": {"data": {"type": "n", "id": "1", "attributes": {"a": 1}}}},
            },
            {"type": "doc-update", "room": "r", "doc": "d", "update": "AAEC"},
            {"type": "doc-sync", "room": "r", "doc": "d", "step": 1, "stateVector": "AQ=="},
            {"type": "awareness", "room": "r", "state": None},
        ):
            self.assertTrue(parse_message(json.dumps(message))["ok"], message)

    def test_bad_messages_give_the_path(self):
        self.assertEqual(("invalid-message", ""), tuple(self.error("{").values())[:2])
        self.assertEqual("type", self.error({"type": "welcome"})["path"])
        self.assertEqual("versions[0]", self.error({"type": "hello", "versions": ["1"]})["path"])
        self.assertEqual("room", self.error({"type": "join", "id": "j", "room": ""})["path"])
        bad_op = {"type": "write", "id": "w", "room": "r", "op": {"op": "upsert", "document": {"data": {"id": "1"}}}}
        self.assertEqual("op.document.data.type", self.error(bad_op)["path"])
        self.assertEqual("op.op", self.error({"type": "write", "id": "w", "room": "r", "op": {"op": "x"}})["path"])
        self.assertEqual("update", self.error({"type": "doc-update", "room": "r", "doc": "d", "update": "!"})["path"])
        self.assertEqual("step", self.error({"type": "doc-sync", "room": "r", "doc": "d", "step": 3})["path"])

    def test_the_limits(self):
        self.assertEqual("too-large", self.error(json.dumps({"type": "ping", "id": "x" * 100}), max_message_bytes=50)["code"])
        self.assertEqual("too-large", self.error({"type": "ping", "id": "x" * 300})["code"])
        deep = {"type": "awareness", "room": "r", "state": {}}
        state = deep["state"]
        for _ in range(40):
            state["a"] = {}
            state = state["a"]
        self.assertEqual("too-large", self.error(deep)["code"])
        self.assertEqual("invalid-message", self.error('{"type":"ping","id":NaN}')["code"])


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.writes = []

        def handle_write(write):
            self.writes.append(write)
            data = write["op"].get("document", {}).get("data")
            if isinstance(data, dict) and data.get("attributes", {}).get("title") == "":
                return {"ok": False, "status": 422, "errors": [{"status": "422", "title": "Invalid"}]}
            if isinstance(data, dict):
                return {"ok": True, "document": {"data": {**data, "attributes": {"edited": True}}}}
            return {"ok": True}

        self.server = DovetailServer(
            authenticate=lambda token: None if token == "bad" else {"id": token},
            authorize=lambda user, room, action: room != "secret",
            handle_write=handle_write,
        )

    def connect(self, token="u1"):
        wire = Wire()
        connection = self.server.connect(wire)
        connection.receive(_hello(token))
        welcome = wire.take()
        return connection, wire, welcome

    def joined(self, room="note:1", token="u1"):
        connection, wire, _ = self.connect(token)
        connection.receive(json.dumps({"type": "join", "id": "j1", "room": room}))
        return connection, wire, wire.take()

    def test_hello_gives_welcome_with_the_user(self):
        _, _, welcome = self.connect()
        self.assertEqual(("welcome", 1, {"id": "u1"}), (welcome["type"], welcome["version"], welcome["user"]))
        self.assertTrue(welcome["session"].startswith("s-"))

    def test_hello_refuses_a_bad_token_and_an_unknown_version(self):
        wire = Wire()
        self.server.connect(wire).receive(_hello("bad"))
        self.assertEqual("unauthorized", wire.take()["code"])
        self.assertEqual(1008, wire.closed_with[0])
        wire = Wire()
        self.server.connect(wire).receive(json.dumps({"type": "hello", "versions": [9]}))
        self.assertEqual("unsupported-version", wire.take()["code"])
        self.assertEqual(1002, wire.closed_with[0])

    def test_a_message_before_hello_and_a_second_hello(self):
        wire = Wire()
        connection = self.server.connect(wire)
        connection.receive(json.dumps({"type": "ping", "id": "p1"}))
        self.assertEqual({"type": "error", "code": "invalid-message", "message": "Send hello first.", "ref": "p1"}, wire.take())
        connection.receive(_hello())
        wire.take()
        connection.receive(_hello())
        self.assertEqual("invalid-message", wire.take()["code"])

    def test_a_frame_that_is_not_valid_gets_an_error(self):
        connection, wire, _ = self.connect()
        connection.receive("nope")
        self.assertEqual(("error", "invalid-message"), (wire.frames[0]["type"], wire.frames[0]["code"]))

    def test_ping(self):
        connection, wire, _ = self.connect()
        connection.receive(json.dumps({"type": "ping", "id": "p1"}))
        self.assertEqual({"type": "pong", "ref": "p1"}, wire.take())

    def test_join_gives_the_cursor_and_the_feed_after_since(self):
        self.server.publish("note:1", {"data": {"type": "note", "id": "1"}})
        self.server.publish("note:1", {"data": {"type": "note", "id": "2"}})
        _, _, ack = self.joined()
        self.assertEqual({"type": "ack", "ref": "j1", "cursor": "c2"}, ack)
        connection, wire, _ = self.connect()
        connection.receive(json.dumps({"type": "join", "id": "j2", "room": "note:1", "since": "c1"}))
        self.assertEqual("c2", wire.take()["cursor"])
        feed = wire.take()
        self.assertEqual(("feed", "c2", "2"), (feed["type"], feed["cursor"], feed["ops"][0]["document"]["data"]["id"]))

    def test_join_needs_the_authorize_hook(self):
        self.assertEqual("forbidden", self.joined("secret")[2]["code"])

    def test_a_user_joins_only_the_own_user_room(self):
        self.assertEqual("ack", self.joined("user:u1")[2]["type"])
        self.assertEqual("forbidden", self.joined("user:u2")[2]["code"])

    def test_publish_and_remove_go_to_each_member(self):
        _, wire, _ = self.joined()
        cursor = self.server.publish("note:1", {"data": {"type": "note", "id": "1"}})
        self.assertEqual("c1", cursor)
        self.assertEqual({"type": "note", "id": "1"}, wire.take()["ops"][0]["document"]["data"])
        self.server.remove("note:1", {"type": "note", "id": "1"})
        self.assertEqual({"op": "delete", "ref": {"type": "note", "id": "1"}}, wire.take()["ops"][0])

    def test_publish_refuses_a_document_that_is_not_valid(self):
        with self.assertRaises(ValueError):
            self.server.publish("note:1", {"data": {"id": "1"}})

    def write(self, connection, wire, data, room="note:1"):
        op = {"op": "upsert", "document": {"data": data}}
        connection.receive(json.dumps({"type": "write", "id": "w1", "room": room, "op": op}))
        return wire.take()

    def test_a_write_goes_to_handle_write_and_its_feed_to_the_other_members(self):
        writer, writer_wire, _ = self.joined()
        _, other_wire, _ = self.joined()
        ack = self.write(writer, writer_wire, {"type": "note", "id": "1", "attributes": {"title": "A"}})
        self.assertEqual(("ack", "w1", "c1"), (ack["type"], ack["ref"], ack["cursor"]))
        self.assertEqual({"edited": True}, ack["document"]["data"]["attributes"])
        self.assertEqual({"edited": True}, other_wire.take()["ops"][0]["document"]["data"]["attributes"])
        self.assertIsNone(writer_wire.take())
        self.assertEqual("note:1", self.writes[0]["room"])
        self.assertEqual({"id": "u1"}, self.writes[0]["user"])

    def test_a_refused_write_gets_reject(self):
        connection, wire, _ = self.joined()
        reject = self.write(connection, wire, {"type": "note", "id": "1", "attributes": {"title": ""}})
        self.assertEqual(("reject", "w1", 422), (reject["type"], reject["ref"], reject["status"]))

    def test_a_write_needs_a_join(self):
        connection, wire, _ = self.connect()
        self.assertEqual("not-joined", self.write(connection, wire, {"type": "note", "id": "1"})["code"])

    def test_a_user_room_takes_only_changes_of_its_notifications(self):
        connection, wire, _ = self.joined("user:u1")
        reject = self.write(connection, wire, {"type": "note", "id": "n1"}, room="user:u1")
        self.assertEqual(("reject", 422), (reject["type"], reject["status"]))
        reject = self.write(connection, wire, {"type": "notification", "id": "n1"}, room="user:u1")
        self.assertEqual(("reject", 404), (reject["type"], reject["status"]))

    def test_leave_stops_the_feed(self):
        connection, wire, _ = self.joined()
        connection.receive(json.dumps({"type": "leave", "id": "l1", "room": "note:1"}))
        self.assertEqual({"type": "ack", "ref": "l1"}, wire.take())
        self.server.publish("note:1", {"data": {"type": "note", "id": "1"}})
        self.assertIsNone(wire.take())

    def test_the_doc_relay(self):
        first, first_wire, _ = self.joined()
        second, second_wire, _ = self.joined()
        first.receive(json.dumps({"type": "doc-update", "room": "note:1", "doc": "body", "update": "AAEC"}))
        relayed = second_wire.take()
        self.assertEqual(("doc-update", "AAEC"), (relayed["type"], relayed["update"]))
        self.assertTrue(relayed["origin"].startswith("s-"))
        self.assertIsNone(first_wire.take())
        second.receive(json.dumps({"type": "doc-sync", "room": "note:1", "doc": "body", "step": 1, "stateVector": ""}))
        self.assertEqual({"type": "doc-sync", "room": "note:1", "doc": "body", "step": 2, "update": "AAEC"}, second_wire.take())
        second.receive(json.dumps({"type": "doc-sync", "room": "note:1", "doc": "other", "step": 1, "stateVector": ""}))
        self.assertEqual("", second_wire.take()["update"])

    def test_awareness_goes_to_the_others_and_ends_at_leave(self):
        first, _, _ = self.joined()
        _, second_wire, _ = self.joined()
        first.receive(json.dumps({"type": "awareness", "room": "note:1", "state": {"typing": True}}))
        state = second_wire.take()
        self.assertEqual(("awareness", {"typing": True}), (state["type"], state["state"]))
        first.closed()
        self.assertEqual(None, second_wire.take()["state"])


class RoutesTest(unittest.TestCase):
    def setUp(self):
        self.server = DovetailServer(authenticate=lambda token: {"id": token or "guest"})
        self.app = FastAPI()
        self.app.include_router(dovetail_routes(self.server, "/dovetail"))
        self.client = TestClient(self.app)

    def test_the_websocket_route_carries_frames(self):
        with self.client.websocket_connect("/dovetail/ws") as socket:
            socket.send_text(_hello())
            self.assertEqual("welcome", json.loads(socket.receive_text())["type"])
            socket.send_text(json.dumps({"type": "join", "id": "j1", "room": "note:1"}))
            self.assertEqual("ack", json.loads(socket.receive_text())["type"])
            self.server.publish("note:1", {"data": {"type": "note", "id": "1"}})
            self.assertEqual("feed", json.loads(socket.receive_text())["type"])

    def test_the_sse_route_opens_and_takes_frames_by_post(self):
        # TestClient reads the whole body, and an SSE stream does not end. So the test drives the
        # ASGI app itself, and reads each chunk of the stream when it arrives.
        asyncio.run(self.sse_scenario())

    async def sse_scenario(self):
        chunks = asyncio.Queue()
        started = {}
        gone = asyncio.Event()
        requested = []

        async def receive():
            if not requested:
                requested.append(True)
                return {"type": "http.request", "body": b"", "more_body": False}
            await gone.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            if message["type"] == "http.response.start":
                started.update(message)
            elif message.get("body"):
                await chunks.put(message["body"].decode())

        async def next_chunk():
            return await asyncio.wait_for(chunks.get(), 5)

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/dovetail/sse",
            "raw_path": b"/dovetail/sse",
            "query_string": b"",
            "root_path": "",
            "headers": [(b"accept", b"text/event-stream")],
            "client": ("test", 1),
            "server": ("test", 80),
        }
        stream = asyncio.create_task(self.app(scope, receive, send))
        opened = await next_chunk()
        self.assertTrue(dict(started["headers"])[b"content-type"].startswith(b"text/event-stream"))
        self.assertTrue(opened.startswith("event: open\ndata: "))
        connection = json.loads(opened.split("data: ", 1)[1])["connection"]
        transport = httpx.ASGITransport(app=self.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            posted = await client.post(f"/dovetail/sse/{connection}", content=_hello())
            self.assertEqual(202, posted.status_code)
            frame = await next_chunk()
            self.assertEqual("welcome", json.loads(frame.removeprefix("data: "))["type"])
            self.server.publish("note:1", {"data": {"type": "note", "id": "1"}})
        gone.set()
        await asyncio.wait_for(stream, 5)
        self.assertEqual(404, (await self.post_after_close(connection)).status_code)

    async def post_after_close(self, connection):
        transport = httpx.ASGITransport(app=self.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post(f"/dovetail/sse/{connection}", content=_hello())

    def test_a_post_to_an_unknown_stream_gets_404(self):
        self.assertEqual(404, self.client.post("/dovetail/sse/nope", content=_hello()).status_code)


if __name__ == "__main__":
    unittest.main()
