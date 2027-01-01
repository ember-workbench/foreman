"""The limits of the parts of the server: each test takes a branch that the other tests do not."""

import json
import threading
import unittest

from foreman_fastapi import Foreman, Resources
from foreman_fastapi.bridge import Bridge
from foreman_fastapi.dovetail import DovetailServer, parse_message
from foreman_fastapi.events import check_machine_event, parse_event
from foreman_fastapi.providers import OpenAIProvider, ProviderError
from foreman_fastapi.runtime import Runtime
from foreman_fastapi.schema import validate
from foreman_fastapi.vault import Vault
from foreman_fastapi.webhooks import WebhookError, Webhooks

USAGE = {"inputTokens": 1, "outputTokens": 1, "cacheReadTokens": 0, "cacheWriteTokens": 0}
TEXT = [{"type": "text", "text": "ok"}]


def _ref(type_, id):
    return {"data": {"type": type_, "id": id}}


class Provider:
    """A provider that keeps its requests and gives one answer for each."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.requests = []

    def chat(self, request, cancel, on_text):
        self.requests.append(json.loads(json.dumps(request)))
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return {"parts": answer, "stopReason": "end", "usage": USAGE}


class Wire:
    """A sink that keeps the frames."""

    def __init__(self):
        self.frames, self.closed_with = [], None

    def send_text(self, text):
        self.frames.append(json.loads(text))

    def close(self, code, reason):
        self.closed_with = (code, reason)


class HistoryTest(unittest.TestCase):
    def setUp(self):
        self.resources = Resources()
        self.errors = []
        self.session = self.resources.insert("session", {"attributes": {"mode": "strict"}})["id"]
        self.agent = self.resources.insert("agent", {"attributes": {"name": "a", "kind": "loop", "model": "m"}})["id"]

    def runtime(self, provider, **options):
        options = {"spawn": lambda work: work(), "on_error": self.errors.append, **options}
        return Runtime(self.resources, provider_for=lambda *_: provider, **options)

    def turn(self, author="agent", state="pending"):
        author_id = self.agent if author == "agent" else "u1"
        attributes = {"author": author, "authorId": author_id, "state": state}
        return self.resources.insert(
            "turn", {"attributes": attributes, "relationships": {"session": _ref("session", self.session)}}
        )

    def message(self, turn, role, *parts):
        data = {"attributes": {"role": role, "parts": list(parts)}, "relationships": {"turn": _ref("turn", turn["id"])}}
        self.resources.insert("message", data)

    def call(self, turn, name, state="succeeded", tool=None):
        relationships = {"turn": _ref("turn", turn["id"]), **({"tool": _ref("tool", tool)} if tool else {})}
        data = {"attributes": {"name": name, "arguments": {"q": 1}, "state": state}, "relationships": relationships}
        return self.resources.insert("tool-call", data)["id"]

    def run_turn(self, runtime):
        self.resources.patch("session", self.session, {"state": "agentTurn"})
        turn = self.turn()
        runtime.start(turn, self.session, [self.agent])
        return self.resources.get("turn", turn["id"])

    def test_the_model_gets_the_texts_the_signed_thinking_and_the_calls_with_a_result(self):
        user, agent = self.turn("user", "done"), self.turn(state="done")
        self.message(user, "system", {"type": "text", "text": "a system text"})
        self.message(user, "user", {"type": "text", "text": ""})
        self.message(user, "user", {"type": "text", "text": "Hi"}, {"type": "text", "text": ""})
        first, second, gone = self.call(agent, "one"), self.call(agent, "two"), self.call(agent, "three")
        calls = [{"type": "tool-call", "toolCall": id} for id in (first, second, gone)]
        signed = {"type": "thinking", "text": "hm", "signature": "s"}
        self.message(agent, "assistant", signed, {"type": "thinking", "text": "no", "signature": None}, *calls)
        results = [{"type": "tool-result", "toolCall": id, "result": 1, "error": None} for id in (first, gone)]
        self.message(agent, "tool", *results)
        self.message(agent, "assistant", signed)
        self.message(agent, "assistant", {"type": "text", "text": "Done"})
        self.resources.delete("tool-call", gone)
        provider = Provider(TEXT)
        self.run_turn(self.runtime(provider))
        use = {"type": "tool-use", "id": first, "name": "one", "arguments": {"q": 1}}
        self.assertEqual(
            [
                {"role": "user", "parts": [{"type": "text", "text": "Hi"}]},
                {"role": "assistant", "parts": [signed, use]},
                {"role": "user", "parts": [results[0]]},
                {"role": "assistant", "parts": [{"type": "text", "text": "Done"}]},
            ],
            provider.requests[0]["messages"],
        )

    def test_the_messages_of_the_turn_that_runs_are_not_in_its_history(self):
        provider = Provider(TEXT)
        turn = self.turn()
        self.message(turn, "user", {"type": "text", "text": "mine"})
        self.resources.patch("session", self.session, {"state": "agentTurn"})
        self.runtime(provider).start(turn, self.session, [self.agent])
        self.assertEqual([], provider.requests[0]["messages"])

    def orphan(self, tool=None, call_state="awaitingApproval"):
        turn = self.turn(state="awaitingHuman")
        self.resources.patch("session", self.session, {"state": "agentTurn"})
        call = self.call(turn, "search", call_state, tool)
        relationships = {"turn": _ref("turn", turn["id"]), "toolCall": _ref("tool-call", call)}
        approval = self.resources.insert(
            "approval", {"attributes": {"kind": "approval", "prompt": "?"}, "relationships": relationships}
        )
        return call, approval["id"]

    def test_an_orphan_call_ends_with_its_error(self):
        def fail(arguments):
            raise KeyError

        tool = self.resources.insert("tool", {"attributes": {"name": "search"}})["id"]
        runtime = self.runtime(Provider(), tools={"search": fail})
        for tool_id, approved, state, error in (
            (tool, True, "failed", "KeyError"),
            (tool, False, "denied", "The tool of the call does not exist."),
            (None, True, "denied", "The tool of the call does not exist."),
        ):
            call, approval = self.orphan(tool_id)
            runtime.resume(approval, approved)
            attributes = self.resources.get("tool-call", call)["attributes"]
            self.assertEqual((state, error), (attributes["state"], attributes["error"]))
            self.assertEqual("idle", self.resources.get("session", self.session)["attributes"]["state"])

    def test_a_failure_with_no_text_has_the_name_of_its_type(self):
        for answer in (KeyError(), ValueError("bad")):
            turn = self.run_turn(self.runtime(Provider(answer)))
            self.assertEqual("error", turn["attributes"]["state"])
        self.assertEqual([KeyError, ValueError], [type(error) for error in self.errors])

    def test_a_failure_after_the_end_of_a_turn_leaves_the_turn(self):
        runtime = self.runtime(Provider(TEXT))
        other = runtime._runs["other"] = object()
        runtime._agent_done = lambda *_: 1 / 0
        turn = self.run_turn(runtime)
        self.assertEqual("done", turn["attributes"]["state"])
        self.assertEqual("idle", self.resources.get("session", self.session)["attributes"]["state"])
        self.assertEqual({"other": other}, runtime._runs)
        self.assertEqual([ZeroDivisionError], [type(error) for error in self.errors])

    def test_a_failure_cancels_only_the_calls_that_are_open(self):
        runtime = self.runtime(Provider([{"type": "tool-use", "id": "u1", "name": "none", "arguments": {}}] * 2))
        decide = runtime._decide
        runs = []
        runtime._decide = lambda *args: decide(*args) if not runs.append(1) and len(runs) == 1 else 1 / 0
        turn = self.run_turn(runtime)
        states = [call["attributes"]["state"] for call in self.resources.list("tool-call", {"turn": turn["id"]})]
        self.assertEqual(["denied", "cancelled"], states)

    def test_an_error_with_no_text_before_it_makes_no_message(self):
        turn = self.run_turn(self.runtime(Provider(ProviderError("The provider answered 500"))))
        self.assertEqual("error", turn["attributes"]["state"])
        self.assertEqual([], self.resources.list("message", {"turn": turn["id"]}))
        self.assertEqual([], self.errors)


class ForemanOptionsTest(unittest.TestCase):
    def test_the_provider_comes_from_the_vault_or_from_the_host(self):
        self.assertIsNone(Foreman(authenticate=lambda _: None).runtime)
        self.assertIsNotNone(Foreman(authenticate=lambda _: None, vault=Vault(key=bytes(32))).runtime)
        own = object()
        foreman = Foreman(authenticate=lambda _: None, vault=Vault(key=bytes(32)), provider_for=own)
        self.assertIs(own, foreman.runtime._provider_for)
        self.assertIsNone(Foreman(authenticate=lambda _: None, provider_for=own, run_turn=lambda *_: None).runtime)

    def test_the_route_of_a_span(self):
        from foreman_fastapi.api import _route_of

        for path, route in (
            ("/version", ("/foreman/version", None)),
            ("/whoami", ("/foreman/whoami", None)),
            ("/none", ("/foreman/*", None)),
            ("/sessions", ("/foreman/sessions", "session")),
            ("/sessions/", ("/foreman/sessions", "session")),
            ("/sessions/1", ("/foreman/sessions/{id}", "session")),
            ("/sessions/1/turns", ("/foreman/*", None)),
            ("/turns/1/stop", ("/foreman/turns/{id}/stop", "turn")),
            ("/turns//stop", ("/foreman/*", None)),
        ):
            self.assertEqual(route, _route_of(path), path)


class ApiTest(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.foreman = Foreman(authenticate=lambda _: {"id": "u1"}, provider_for=lambda *_: Provider(TEXT))
        self.foreman.bridge.on_event(self.events.append)
        self.addCleanup(self.foreman.runtime.shutdown)

    def request(self, method, path, query="", body=None):
        headers = {"authorization": "Bearer t", "content-type": "application/vnd.api+json"}
        answer = self.foreman.api.handle(method, path, query, headers, None if body is None else json.dumps(body).encode())
        return answer.status, json.loads(answer.body)

    def test_the_mode_of_a_turn_changes_an_idle_session_with_another_mode(self):
        resources = self.foreman.resources
        agent = resources.insert("agent", {"attributes": {"name": "a", "kind": "loop", "model": "m"}})["id"]
        for state, mode, events in (
            ("idle", "handoff", ["setMode", "submit"]),
            ("idle", "strict", ["submit"]),
            ("idle", None, ["submit"]),
            ("userTurn", "handoff", ["submit"]),
        ):
            session = resources.insert("session", {"attributes": {"mode": "strict", "state": state}})["id"]
            attributes = {"author": "agent", "authorId": agent, "mode": mode}
            data = {"type": "turn", "attributes": attributes, "relationships": {"session": _ref("session", session)}}
            self.events.clear()
            self.assertEqual(201, self.request("POST", "/turns", body={"data": data})[0])
            self.foreman.runtime.wait(5)
            fired = [e["event"] for e in self.events if e["type"] == "machine" and e["machine"] == "session"]
            self.assertEqual([*events, "agentDone"], fired)

    def test_the_link_of_the_next_page_has_one_cursor(self):
        ids = [self.foreman.resources.insert("session", {"attributes": {"mode": "strict"}})["id"] for _ in range(4)]
        _, body = self.request("GET", "/sessions", f"page[size]=1&page[after]={ids[0]}")
        self.assertEqual([ids[1]], [record["id"] for record in body["data"]])
        self.assertEqual(f"/foreman/sessions?page%5Bsize%5D=1&page%5Bafter%5D={ids[1]}", body["links"]["next"])

    def test_a_session_that_an_agent_holds_takes_a_change_with_no_mode(self):
        session = self.foreman.resources.insert("session", {"attributes": {"mode": "strict", "state": "agentTurn"}})["id"]
        data = {"type": "session", "id": session, "attributes": {"title": "New"}}
        self.assertEqual(200, self.request("PATCH", f"/sessions/{session}", body={"data": data})[0])


class SchemaTest(unittest.TestCase):
    def test_the_lengths_of_a_text(self):
        rules = {"minLength": 2, "maxLength": 3}
        keywords = [getattr(validate(rules, text, ""), "keyword", None) for text in ("a", "ab", "abc", "abcd")]
        self.assertEqual(["minLength", None, None, "maxLength"], keywords)

    def test_the_count_of_the_arguments_of_a_machine_event(self):
        self.assertIsNone(check_machine_event("tool-call", "deny", []))
        self.assertEqual("deny takes 0 to 1 arguments, not 2", check_machine_event("tool-call", "deny", ["a", "b"]))
        self.assertEqual("fail takes 1 arguments, not 0", check_machine_event("tool-call", "fail", []))

    def test_an_event_of_the_largest_size(self):
        event = {"v": 1, "session": "s", "seq": 0, "at": "2026-12-04T10:00:00Z", "type": "error", "code": "c", "message": "m"}
        size = len(json.dumps(event, separators=(",", ":")))
        for value in (event, json.dumps(event, separators=(",", ":"))):
            self.assertTrue(parse_event(value, limits={"max_event_bytes": size})["ok"])
            error = parse_event(value, limits={"max_event_bytes": size - 1})["error"]
            self.assertEqual("too-large", error["code"])


class ProviderTest(unittest.TestCase):
    def test_a_cancel_stops_the_read_of_the_answer(self):
        cancel = threading.Event()

        def chunks(before):
            yield b'data: {"choices": [{"delta": {"content": "a"}, "finish_reason": "stop"}]}\n\n'
            cancel.set()
            if not before:
                yield b"data: [DONE]\n\n"

        for before in (True, False):
            cancel.clear()
            provider = OpenAIProvider(transport=lambda *_, before=before: (200, chunks(before)))
            with self.assertRaises(ProviderError) as raised:
                provider.chat({"model": "m", "messages": []}, cancel, lambda _: None)
            self.assertEqual("cancelled", raised.exception.code)

    def test_a_message_has_only_the_fields_that_it_needs(self):
        use = {"type": "tool-use", "id": "t1", "name": "n", "arguments": {}}
        call = {"id": "t1", "type": "function", "function": {"name": "n", "arguments": "{}"}}
        for parts, expected in (
            ([{"type": "text", "text": "a"}], [{"role": "assistant", "content": "a"}]),
            ([use], [{"role": "assistant", "content": None, "tool_calls": [call]}]),
            ([{"type": "thinking", "text": "hm"}], []),
        ):
            self.assertEqual(expected, OpenAIProvider._convert({"role": "assistant", "parts": parts}))


class WebhookUrlTest(unittest.TestCase):
    def test_the_url_has_a_scheme_a_host_and_no_user(self):
        def refusal(url, **options):
            client = Webhooks(["a.test"], "s", transport=lambda *_: (200, b"1"), resolver=lambda _: ["93.184.216.34"], **options)
            try:
                return client.call(url, {})
            except WebhookError as error:
                return str(error)

        self.assertEqual("The webhook URL is not valid: https://[a", refusal("https://[a"))
        self.assertEqual("A webhook URL must use https.", refusal("ftp://a.test/", allow_http=True))
        self.assertEqual("A webhook URL must use https.", refusal("http://a.test/"))
        self.assertEqual(1, refusal("http://a.test/", allow_http=True))
        for user in ("u@", ":@", ":p@", "u:p@"):
            self.assertEqual("A webhook URL must not hold a user name or a password.", refusal(f"https://{user}a.test/"))
        self.assertEqual("The host None is not on the webhook allow list.", refusal("https:///x"))


class DovetailLimitsTest(unittest.TestCase):
    def connect(self, server, **hello):
        wire = Wire()
        connection = server.connect(wire)
        connection.receive(json.dumps({"type": "hello", "versions": [1], **hello}))
        return connection, wire

    def test_a_connection_joins_at_most_max_rooms(self):
        connection, wire = self.connect(DovetailServer(limits={"max_rooms": 1}))
        for room in ("a", "a", "b"):
            connection.receive(json.dumps({"type": "join", "id": room, "room": room}))
        self.assertEqual(["welcome", "ack", "ack", "error"], [frame["type"] for frame in wire.frames])
        self.assertNotIn("user", wire.frames[0])
        self.assertEqual("rate-limited", wire.frames[-1]["code"])

    def test_a_join_with_a_cursor_that_is_not_valid_gets_no_feed(self):
        server = DovetailServer()
        server.publish("a", {"data": {"type": "note", "id": "1"}})
        for since, types in (("c0", ["ack", "feed"]), ("c1", ["ack"]), ("cx", ["ack"]), ("0", ["ack"])):
            connection, wire = self.connect(server)
            connection.receive(json.dumps({"type": "join", "id": "j", "room": "a", "since": since}))
            self.assertEqual(types, [frame["type"] for frame in wire.frames[1:]], since)

    def problem(self, document):
        message = {"type": "write", "id": "w", "room": "r", "op": {"op": "upsert", "document": document}}
        result = parse_message(json.dumps(message))
        return None if result["ok"] else result["error"]["path"].removeprefix("op.document")

    def test_each_part_of_a_document_is_checked(self):
        good = {"type": "note", "id": "1"}
        bad = {"type": "note"}
        for document, path in (
            ({"data": None}, None),
            ({"data": [good]}, None),
            ({"data": {**good, "relationships": {"a": {}, "b": {"data": None}, "c": {"data": [good]}}}}, None),
            ({}, ".data"),
            ({"data": [good, bad]}, ".data[1].id"),
            ({"data": {**good, "relationships": {"a": {"data": bad}}}}, ".data.relationships.a.data.id"),
            ({"data": {**good, "relationships": {"a": {"data": [good, bad]}}}}, ".data.relationships.a.data[1].id"),
            ({"data": {**good, "attributes": 1}}, ".data.attributes"),
            ({"data": good, "included": [good, bad]}, ".included[1].id"),
            ({"data": good, "included": None}, ".included"),
            ({"data": good, "meta": 1}, ".meta"),
        ):
            self.assertEqual(path, self.problem(document), document)


class BridgeWriteTest(unittest.TestCase):
    def setUp(self):
        self.bridge = Bridge(Resources(), fallback_write=lambda write: {"ok": True, "room": write["room"]})
        self.bridge.server = DovetailServer()

    def write(self, room, data):
        return self.bridge.handle_write({"room": room, "op": {"op": "upsert", "document": {"data": data}}})

    def test_a_write_is_one_result_of_a_call_of_its_session(self):
        self.assertEqual({"ok": True, "room": "other"}, self.write("other", None))
        refused = Bridge(Resources()).handle_write({"room": "other", "op": {}})
        self.assertEqual("This room takes no writes.", refused["errors"][0]["title"])
        for data in (None, [], {"type": "note", "attributes": {}}, {"type": "foreman-event"}):
            self.assertEqual("A write must be one foreman-event resource.", self.write("session:s1", data)["errors"][0]["title"])

    def test_an_error_result_goes_to_the_waiting_call_of_the_same_session(self):
        answers = []
        call = {"toolCall": "c1", "turn": "t1", "name": "n", "arguments": {}}
        waiting = threading.Thread(target=lambda: answers.append(self.bridge.request_client_tool("s1", call, timeout=5)))
        waiting.start()
        while self.bridge.pending_tool_calls() == 0:
            threading.Event().wait(0.001)
        event = {"v": 1, "seq": 0, "at": "2026-12-04T10:00:00Z", "type": "tool.result", "toolCall": "c1", "ok": False}

        def send(session):
            attributes = {"event": {**event, "session": session, "error": {"message": "no"}}}
            return self.write(f"session:{session}", {"type": "foreman-event", "id": "r", "attributes": attributes})

        self.assertEqual(409, send("s2")["status"])
        self.assertTrue(send("s1")["ok"])
        waiting.join(5)
        self.assertEqual([{"ok": False, "error": {"message": "no"}}], answers)
        self.assertEqual(409, send("s1")["status"])


if __name__ == "__main__":
    unittest.main()
