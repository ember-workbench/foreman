"""What the server does when a store, a provider or a broker fails, and when two requests come at
the same time."""

import json
import math
import pathlib
import tempfile
import threading
import time
import unittest

from fastapi.testclient import TestClient

from foreman_fastapi import Foreman, RateLimiter, Resources
from foreman_fastapi.app import read_body
from foreman_fastapi.events import loads, parse_event
from foreman_fastapi.memory_store import MemoryStore
from foreman_fastapi.providers import ProviderError
from foreman_fastapi.schema import ResourceError, validate

MEDIA = "application/vnd.api+json"
USAGE = {"inputTokens": 1, "outputTokens": 1, "cacheReadTokens": 0, "cacheWriteTokens": 0}
MANY = {"capacity": 1000, "refill_per_second": 1}


def _ref(type_, id):
    return {"data": {"type": type_, "id": id}}


class SlowStore(MemoryStore):
    """A store whose reads take some time when `slow` is on, so two requests can overlap."""

    slow = False

    def get(self, type_, id):
        record = super().get(type_, id)
        if self.slow:
            time.sleep(0.02)
        return record


def together(*works):
    """Runs the works at the same time. Gives the result or the error of each one."""
    results = [None] * len(works)
    start = threading.Barrier(len(works))

    def run(index, work):
        start.wait()
        try:
            results[index] = work()
        except Exception as error:
            results[index] = error

    threads = [threading.Thread(target=run, args=item) for item in enumerate(works)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
    return results


class ResourceRaceTest(unittest.TestCase):
    def setUp(self):
        self.store = SlowStore()
        self.resources = Resources(store=self.store)

    def test_two_changes_at_the_same_time_both_stay(self):
        session = self.resources.insert("session", {"attributes": {"mode": "strict"}})
        self.store.slow = True
        together(
            lambda: self.resources.patch("session", session["id"], {"title": "New"}),
            lambda: self.resources.patch("session", session["id"], {"state": "agentTurn"}),
        )
        attributes = self.resources.get("session", session["id"])["attributes"]
        self.assertEqual(("New", "agentTurn"), (attributes["title"], attributes["state"]))

    def test_one_of_two_creates_with_the_same_id_wins(self):
        self.store.slow = True
        body = {"data": {"type": "session", "id": "s1", "attributes": {"mode": "strict"}}}
        results = together(*[lambda: self.resources.create("session", body)] * 2)
        self.assertEqual(["conflict"], [r.code for r in results if isinstance(r, ResourceError)])

    def test_a_change_passes_when_the_related_resource_is_gone(self):
        tool = self.resources.insert("tool", {"attributes": {"name": "search"}})
        relationships = {"tool": _ref("tool", tool["id"])}
        call = self.resources.insert("tool-call", {"attributes": {"name": "search"}, "relationships": relationships})
        self.resources.delete("tool", tool["id"])
        changed = self.resources.patch("tool-call", call["id"], {"state": "denied"})
        self.assertEqual("denied", changed["attributes"]["state"])
        self.assertEqual(relationships, changed["relationships"])
        with self.assertRaises(ResourceError) as raised:
            self.resources.patch("tool-call", call["id"], {}, {"tool": _ref("tool", "none")})
        self.assertEqual("/data/relationships/tool", raised.exception.pointer)


class FakeProvider:
    """A provider that runs `chat(cancel, on_text)` of the test."""

    def __init__(self, chat):
        self._chat = chat

    def chat(self, request, cancel, on_text):
        parts = self._chat(cancel, on_text)
        return {"parts": parts, "stopReason": "end", "usage": USAGE}


class ServerCase(unittest.TestCase):
    def serve(self, chat=None, provider_for=None, **options):
        self.errors, self.events = [], []
        self.foreman = Foreman(
            authenticate={"t": {"id": "u1"}}.get,
            rate_limiter=RateLimiter(per_user=MANY, registry_writes=MANY),
            provider_for=provider_for or (lambda agent, provider: FakeProvider(chat)),
            on_error=self.errors.append,
            **options,
        )
        self.foreman.bridge.on_event(self.events.append)
        self.resources = self.foreman.resources
        self.addCleanup(self.foreman.runtime.shutdown)
        self.client = TestClient(self.foreman.app())

    def request(self, method, path, body=None, headers=None):
        sent = {"accept": MEDIA, "authorization": "Bearer t", "content-type": MEDIA, **(headers or {})}
        content = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
        response = self.client.request(method, "/foreman" + path, content=content, headers=sent)
        return response.status_code, response.json() if response.content else None

    def session(self):
        return self.resources.insert("session", {"attributes": {"mode": "strict"}})["id"]

    def turn_body(self, session_id):
        agent = self.resources.insert("agent", {"attributes": {"name": f"a{time.monotonic_ns()}", "kind": "loop", "model": "m"}})
        attributes = {"author": "agent", "authorId": agent["id"]}
        return {"data": {"type": "turn", "attributes": attributes, "relationships": {"session": _ref("session", session_id)}}}

    def turn(self):
        session_id = self.session()
        status, body = self.request("POST", "/turns", self.turn_body(session_id))
        self.assertEqual(201, status, body)
        return session_id, body["data"]["id"]

    def attributes(self, type_, id):
        return self.resources.find(type_, id)["attributes"]

    def until(self, check):
        end = time.monotonic() + 5
        while not check():
            self.assertLess(time.monotonic(), end, "the condition did not come true")
            time.sleep(0.002)


class RuntimeFailureTest(ServerCase):
    def test_a_failure_of_the_run_ends_the_turn_and_frees_the_session(self):
        def no_provider(agent, provider):
            raise ProviderError("The agent has no provider.")

        def broken(cancel, on_text):
            raise ValueError("The answer is not JSON")

        for options, message in (({"provider_for": no_provider}, "The agent has no provider."), ({"chat": broken}, "The answer is not JSON")):
            self.serve(**options)
            session_id, turn_id = self.turn()
            self.foreman.runtime.wait(5)
            turn = self.attributes("turn", turn_id)
            self.assertEqual("error", turn["state"])
            self.assertIsNotNone(turn["endedAt"])
            self.assertEqual("idle", self.attributes("session", session_id)["state"])
            self.assertEqual([message], [e["args"][0] for e in self.events if e.get("event") == "fail"])
            self.assertEqual([message], [str(error) for error in self.errors])

    def test_a_failure_cancels_the_open_tool_calls(self):
        self.serve(lambda cancel, on_text: [{"type": "tool-use", "id": "u1", "name": "none", "arguments": {}}])
        self.foreman.runtime._decide = lambda *_: 1 / 0
        _, turn_id = self.turn()
        self.foreman.runtime.wait(5)
        [call] = self.resources.list("tool-call", {"turn": turn_id})
        self.assertEqual("cancelled", call["attributes"]["state"])
        self.assertEqual("error", self.attributes("turn", turn_id)["state"])

    def test_a_failure_of_the_store_goes_to_on_error(self):
        go = threading.Event()

        def chat(cancel, on_text):
            go.wait(5)
            return [{"type": "text", "text": "ok"}]

        self.serve(chat)
        self.turn()

        def down(*_):
            raise OSError("The database is down")

        self.resources.store.put = down
        go.set()
        self.foreman.runtime.wait(5)
        self.assertEqual(["The database is down"] * 2, [str(error) for error in self.errors])

    def test_the_text_so_far_stays_after_a_stop_and_after_an_error(self):
        def stopped(cancel, on_text):
            on_text("Half of ")
            on_text("an answer")
            cancel.wait(5)
            raise ProviderError("The turn was stopped.", code="cancelled")

        def failed(cancel, on_text):
            on_text("Half of an answer")
            raise ProviderError("The provider answered 500")

        for chat, stop, state in ((stopped, True, "cancelled"), (failed, False, "error")):
            self.serve(chat)
            _, turn_id = self.turn()
            self.until(lambda: any(e["type"] == "token.delta" and e["text"].endswith("answer") for e in self.events))
            if stop:
                self.request("POST", f"/turns/{turn_id}/stop", b"")
            self.foreman.runtime.wait(5)
            self.assertEqual(state, self.attributes("turn", turn_id)["state"])
            [message] = self.resources.list("message", {"turn": turn_id})
            [delta] = {e["message"] for e in self.events if e["type"] == "token.delta"}
            self.assertEqual(delta, message["id"])
            self.assertEqual([{"type": "text", "text": "Half of an answer"}], message["attributes"]["parts"])

    def test_a_failure_to_list_the_hooks_does_not_stop_the_turn(self):
        class Client:
            def call(self, url, payload):
                pass

        self.serve(lambda cancel, on_text: [{"type": "text", "text": "ok"}], webhooks=Client())
        listed = self.resources.list

        def list_(type_, filter=None):
            if type_ == "hook":
                raise OSError("The database is down")
            return listed(type_, filter)

        self.resources.list = list_
        _, turn_id = self.turn()
        self.foreman.runtime.wait(5)
        self.assertEqual("done", self.attributes("turn", turn_id)["state"])
        self.assertEqual({"The database is down"}, {str(error) for error in self.errors})


class ApiRaceTest(ServerCase):
    def wait_chat(self, cancel, on_text):
        cancel.wait(5)
        raise ProviderError("The turn was stopped.", code="cancelled")

    def test_one_of_two_agent_turns_at_the_same_time_gets_session_busy(self):
        self.serve(self.wait_chat, store=SlowStore())
        session_id = self.session()
        bodies = [self.turn_body(session_id), self.turn_body(session_id)]
        self.resources.store.slow = True
        results = together(*[lambda body=body: self.request("POST", "/turns", body) for body in bodies])
        self.resources.store.slow = False
        self.assertEqual([201, 409], sorted(status for status, _ in results), results)
        self.assertEqual(["session-busy"], [body["errors"][0]["code"] for status, body in results if status == 409])
        self.assertEqual(1, len(self.resources.list("turn", {"session": session_id})))

    def test_an_agent_turn_in_a_paused_session_is_a_conflict(self):
        self.serve(self.wait_chat)
        session_id = self.session()
        self.resources.patch("session", session_id, {"state": "paused"})
        status, body = self.request("POST", "/turns", self.turn_body(session_id))
        self.assertEqual((409, "conflict"), (status, body["errors"][0]["code"]))
        self.assertEqual([], self.resources.list("turn", {"session": session_id}))

    def test_an_approval_takes_one_of_two_answers(self):
        self.serve(self.wait_chat, store=SlowStore())
        approval = self.resources.insert("approval", {"attributes": {"kind": "approval", "prompt": "Run?"}})["id"]
        self.resources.store.slow = True
        works = [
            lambda answer=answer: self.request(
                "PATCH", f"/approvals/{approval}", {"data": {"type": "approval", "id": approval, "attributes": {"answer": answer}}}
            )
            for answer in ("approve", "deny")
        ]
        self.assertEqual([200, 422], sorted(status for status, _ in together(*works)))

    def test_the_mode_of_a_session_stays_while_an_agent_runs(self):
        self.serve(self.wait_chat)
        session_id, _ = self.turn()

        def patch(**attributes):
            return self.request("PATCH", f"/sessions/{session_id}", {"data": {"type": "session", "id": session_id, "attributes": attributes}})

        status, body = patch(mode="handoff")
        self.assertEqual((422, "/data/attributes/mode"), (status, body["errors"][0]["source"]["pointer"]))
        self.assertEqual("The mode can change only when the session is idle.", body["errors"][0]["detail"])
        self.assertEqual(200, patch(mode="strict", title="New")[0])
        self.foreman.runtime.shutdown()
        self.resources.patch("session", session_id, {"state": "idle"})
        self.assertEqual("handoff", patch(mode="handoff")[1]["data"]["attributes"]["mode"])


class FileContentStore:
    """A plain content store on disk. Its `delete` raises for an id that has no bytes."""

    def __init__(self, folder):
        self.folder = pathlib.Path(folder)

    def put(self, id, media_type, data):
        (self.folder / id).write_bytes(data)

    def get(self, id):
        path = self.folder / id
        return ("text/plain", path.read_bytes()) if path.exists() else None

    def delete(self, id):
        (self.folder / id).unlink()


class DeleteTest(ServerCase):
    def upload(self, session_id=None):
        relationships = {"session": _ref("session", session_id)} if session_id else {}
        attributes = {"name": "a.txt", "mediaType": "text/plain"}
        attachment = self.resources.insert("attachment", {"attributes": attributes, "relationships": relationships})["id"]
        status, _ = self.request("POST", f"/attachments/{attachment}/content", b"secret", {"content-type": "text/plain"})
        self.assertEqual(200, status)
        return attachment

    def test_the_delete_of_a_session_stops_its_run_and_removes_its_attachments(self):
        self.serve(lambda cancel, on_text: self.stops.append(cancel.wait(5)) or [])
        self.stops = []
        session_id, _ = self.turn()
        attachment = self.upload(session_id)
        self.assertEqual(204, self.request("DELETE", f"/sessions/{session_id}")[0])
        self.foreman.runtime.wait(5)
        self.assertEqual([True], self.stops)
        self.assertIsNone(self.resources.get("attachment", attachment))
        self.assertIsNone(self.foreman.api._contents.get(attachment))
        self.assertEqual([], self.resources.list("turn"))
        self.assertEqual([], self.errors)

    def test_the_delete_of_a_session_leaves_no_text_of_its_run(self):
        def chat(cancel, on_text):
            on_text("Half")
            self.streams.set()
            cancel.wait(5)
            raise ProviderError("The turn was stopped.", code="cancelled")

        self.streams = threading.Event()
        self.serve(chat)
        session_id, _ = self.turn()
        self.assertTrue(self.streams.wait(5))
        listed = self.resources.list

        def slow_list(type_, filter=None):
            found = listed(type_, filter)
            if type_ == "message":
                time.sleep(0.1)  # The run can keep its text now.
            return found

        self.resources.list = slow_list
        self.assertEqual(204, self.request("DELETE", f"/sessions/{session_id}")[0])
        self.foreman.runtime.wait(5)
        self.assertEqual([], listed("message"))
        self.assertEqual([], self.errors)

    def turn_of(self, session_id, count):
        """Posts a turn with `count` agents."""
        body = self.turn_body(session_id)
        agents = [self.turn_body(session_id)["data"]["attributes"]["authorId"] for _ in range(count - 1)]
        agents.insert(0, body["data"]["attributes"]["authorId"])
        body["data"]["relationships"]["agents"] = {"data": [{"type": "agent", "id": id} for id in agents]}
        self.assertEqual(201, self.request("POST", "/turns", body)[0])

    def left(self):
        """The number of records of each type that a deleted session must not leave."""
        types = ("session", "turn", "message", "tool-call", "approval", "attachment")
        return {type_: len(records) for type_ in types if (records := self.resources.list(type_))}

    def test_the_delete_of_a_session_removes_the_turns_that_its_run_makes_during_the_delete(self):
        for count in (1, 2, 3):
            for earlier in (0, 2):
                with self.subTest(agents=count, earlier=earlier):
                    started, go = threading.Event(), threading.Event()

                    def chat(cancel, on_text):
                        started.set()
                        go.wait(5)
                        return [{"type": "text", "text": "Done."}]

                    self.serve(chat)
                    session_id = self.session()
                    for _ in range(earlier):
                        user = {"author": "user", "authorId": "u1", "state": "done"}
                        self.resources.insert("turn", {"attributes": user, "relationships": {"session": _ref("session", session_id)}})
                    self.turn_of(session_id, count)
                    self.assertTrue(started.wait(5))
                    listed = self.resources.list

                    def slow_list(type_, filter=None):
                        found = listed(type_, filter)
                        if type_ == "turn" and not go.is_set():
                            go.set()  # The run makes the turns of its next agents now.
                            self.foreman.runtime.wait(5)
                        return found

                    self.resources.list = slow_list
                    self.assertEqual(204, self.request("DELETE", f"/sessions/{session_id}")[0])
                    self.assertEqual({}, self.left())
                    self.assertEqual([], self.errors)

    def test_the_delete_of_a_session_removes_what_a_request_adds_during_the_delete(self):
        self.serve()
        session_id = self.session()
        relationships = {"session": _ref("session", session_id)}
        user = {"attributes": {"author": "user", "authorId": "u1", "state": "done"}, "relationships": relationships}

        def add_message(turn_id):
            text = {"role": "user", "parts": [{"type": "text", "text": "Hi"}]}
            self.resources.insert("message", {"attributes": text, "relationships": {"turn": _ref("turn", turn_id)}})

        self.resources.insert("turn", user)
        delete, attachments = self.resources.delete, []

        def late_delete(type_, id):
            if type_ == "turn":
                add_message(id)
            if type_ == "session":
                add_message(self.resources.insert("turn", user)["id"])
                attachments.append(self.upload(session_id))
            return delete(type_, id)

        self.resources.delete = late_delete
        self.assertEqual(204, self.request("DELETE", f"/sessions/{session_id}")[0])
        self.assertEqual({}, self.left())
        self.assertIsNone(self.foreman.api._contents.get(attachments[0]))

    def test_the_delete_of_a_session_tells_the_clients_of_each_record(self):
        self.serve(lambda cancel, on_text: [{"type": "text", "text": "Done."}])
        session_id, _ = self.turn()
        self.foreman.runtime.wait(5)
        removed = []
        self.foreman.bridge.server.remove = lambda room, ref: removed.append(ref["type"])
        self.assertEqual(204, self.request("DELETE", f"/sessions/{session_id}")[0])
        self.assertEqual(["message", "turn", "session"], removed)

    def test_the_delete_of_an_unknown_attachment_does_not_call_the_content_store(self):
        self.serve()
        deleted = []
        self.foreman.api._contents.delete = deleted.append
        self.assertEqual(404, self.request("DELETE", "/attachments/none")[0])
        self.assertEqual([], deleted)

    def test_the_delete_of_an_attachment_removes_its_bytes(self):
        self.serve()
        attachment = self.upload()
        self.assertEqual(204, self.request("DELETE", f"/attachments/{attachment}")[0])
        self.assertIsNone(self.foreman.api._contents.get(attachment))

    def test_an_upload_that_runs_during_the_delete_leaves_no_bytes(self):
        for target in ("attachments", "sessions"):
            for when in ("before the bytes", "after the bytes", "before a failure"):
                with self.subTest(delete=target, when=when):
                    self.serve()
                    contents = self.foreman.api._contents
                    started, go = threading.Event(), threading.Event()
                    put = contents.put

                    def slow_put(id, media_type, data):
                        if when == "after the bytes":
                            put(id, media_type, data)
                        started.set()
                        go.wait(5)
                        if when != "after the bytes":
                            put(id, media_type, data)
                        if when == "before a failure":
                            raise OSError("The disk is slow.")

                    contents.put = slow_put
                    session_id = self.session()
                    data = {"attributes": {"name": "a.txt", "mediaType": "text/plain"}, "relationships": {"session": _ref("session", session_id)}}
                    id = self.resources.insert("attachment", data)["id"]
                    statuses = []

                    def upload():
                        path = f"/attachments/{id}/content"
                        statuses.append(self.request("POST", path, b"secret", {"content-type": "text/plain"})[0])

                    thread = threading.Thread(target=upload)
                    thread.start()
                    self.assertTrue(started.wait(5))
                    path = f"/attachments/{id}" if target == "attachments" else f"/sessions/{session_id}"
                    self.assertEqual(204, self.request("DELETE", path)[0])
                    go.set()
                    thread.join(5)
                    self.assertEqual([500 if when == "before a failure" else 404], statuses)
                    self.assertIsNone(contents.get(id))

    def test_an_upload_between_the_two_deletes_of_an_attachment_leaves_no_bytes(self):
        self.serve()
        attachment = self.resources.insert("attachment", {"attributes": {"name": "a.txt", "mediaType": "text/plain"}})["id"]
        delete = self.resources.delete

        def late_delete(type_, id):
            path = f"/attachments/{attachment}/content"
            self.assertEqual(200, self.request("POST", path, b"secret", {"content-type": "text/plain"})[0])
            return delete(type_, id)

        self.resources.delete = late_delete
        self.assertEqual(204, self.request("DELETE", f"/attachments/{attachment}")[0])
        self.assertIsNone(self.foreman.api._contents.get(attachment))

    def test_a_delete_can_go_again_after_the_content_store_failed(self):
        self.serve()
        attachment = self.upload()
        contents = self.foreman.api._contents
        delete, fails = contents.delete, [OSError("The disk is gone.")]

        def broken_delete(id):
            if fails:
                raise fails.pop()
            return delete(id)

        contents.delete = broken_delete
        self.assertEqual(500, self.request("DELETE", f"/attachments/{attachment}")[0])
        self.assertEqual(204, self.request("DELETE", f"/attachments/{attachment}")[0])
        self.assertIsNone(contents.get(attachment))

    def test_an_upload_that_fails_keeps_the_bytes_of_an_attachment_that_is_there(self):
        self.serve()
        attachment = self.upload()
        self.assertEqual(409, self.request("POST", f"/attachments/{attachment}/content", b"new", {"content-type": "text/plain"})[0])
        self.assertEqual(b"secret", self.foreman.api._contents.get(attachment)[1])

    def test_a_content_store_that_raises_for_a_missing_id_works(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        contents = FileContentStore(folder.name)
        self.serve(content_store=contents)

        def add(session_id):
            data = {"attributes": {"name": "a.txt", "mediaType": "text/plain"}, "relationships": {"session": _ref("session", session_id)}}
            return self.resources.insert("attachment", data)["id"]

        with self.subTest("a file, with its bytes and before them"):
            for id in (self.upload(), add(self.session())):
                self.assertEqual(204, self.request("DELETE", f"/attachments/{id}")[0])
        with self.subTest("a session with files"):
            session_id = self.session()
            for _ in range(3):
                self.upload(session_id)
            add(session_id)
            self.assertEqual(204, self.request("DELETE", f"/sessions/{session_id}")[0])
            self.assertIsNone(self.resources.get("session", session_id))
        with self.subTest("a delete during an upload that fails before the bytes"):
            id = add(self.session())

            def broken_put(id, media_type, data):
                self.assertEqual(204, self.request("DELETE", f"/attachments/{id}")[0])
                raise OSError("The disk is full.")

            contents.put = broken_put
            self.request("POST", f"/attachments/{id}/content", b"secret", {"content-type": "text/plain"})
            self.assertEqual(["The disk is full."], [str(error) for error in self.errors])
        self.assertEqual([], self.resources.list("attachment"))
        self.assertEqual([], list(contents.folder.iterdir()))

    def test_a_content_store_with_no_delete_works(self):
        class Contents:
            def __init__(self):
                self.items = {}

            def put(self, id, media_type, data):
                self.items[id] = (media_type, data)

            def get(self, id):
                return self.items.get(id)

        self.serve(content_store=Contents())
        attachment = self.upload()
        self.assertEqual(204, self.request("DELETE", f"/attachments/{attachment}")[0])
        self.assertEqual(404, self.request("DELETE", f"/attachments/{attachment}")[0])


class BadInputTest(ServerCase):
    def test_a_page_size_has_only_the_digits_0_to_9(self):
        self.serve()
        for size, status in (("1", 200), ("0010", 200), ("1000", 200), ("0", 400), ("1001", 400), ("²", 400), ("٣", 400), ("9" * 5000, 400)):
            self.assertEqual(status, self.request("GET", f"/sessions?page[size]={size}")[0], size[:5])
        for limit in ("²", "9" * 5000, "x", "2"):
            self.assertEqual(200, self.request("GET", f"/dovetail/notifications?limit={limit}")[0], limit[:5])
        self.assertEqual([], self.errors)

    def test_a_body_that_is_nested_too_deep_is_a_bad_request(self):
        self.serve()
        self.assertEqual(400, self.request("POST", "/sessions", b"[" * 200_000)[0])
        self.assertEqual([], self.errors)
        with self.assertRaises(ValueError):
            loads("[" * 200_000)
        self.assertEqual("is not JSON", parse_event("[" * 200_000)["error"]["message"])

    def test_a_whole_number_can_have_many_digits(self):
        self.assertIsNone(validate({"type": "integer"}, 10**400, ""))
        self.assertIsNone(validate({"type": "integer"}, 2.0, ""))
        self.assertEqual("must be integer", validate({"type": "integer"}, 2.5, "").message)
        self.assertEqual("must be integer", validate({"type": "integer"}, math.inf, "").message)

    def test_a_time_and_a_url_do_not_end_with_a_line_end(self):
        event = {"v": 1, "session": "s", "seq": 0, "type": "error", "code": "c", "message": "m", "at": "2026-12-04T10:00:00Z"}
        self.assertTrue(parse_event(event)["ok"])
        self.assertEqual("at", parse_event({**event, "at": event["at"] + "\n"})["error"]["path"])
        for name, value in (("date-time", event["at"]), ("uri", "https://a.test/x"), ("uri-reference", "/x")):
            self.assertIsNone(validate({"format": name}, value, ""), name)
            self.assertEqual("format", validate({"format": name}, value + "\n", "").keyword, name)


class Upload:
    """The part of a request that `read_body` reads."""

    def __init__(self, chunks):
        self.read = 0
        self._chunks = chunks

    async def stream(self):
        for chunk in self._chunks:
            self.read += 1
            yield chunk


class ReadBodyTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_read_of_a_large_upload_stops_after_the_limit(self):
        upload = Upload([b"12345"] * 100)
        self.assertEqual(b"1234512345", await read_body(upload, 9))
        self.assertEqual(2, upload.read)
        self.assertEqual(b"1234512345", await read_body(Upload([b"12345"] * 2), 10))
        self.assertEqual(500, len(await read_body(Upload([b"12345"] * 100), None)))


class UploadLimitTest(ServerCase):
    def test_a_large_upload_gets_422_and_other_bodies_have_no_limit(self):
        self.serve(max_attachment_bytes=10)
        attachment = self.resources.insert("attachment", {"attributes": {"name": "a", "mediaType": "text/plain"}})["id"]
        status, body = self.request("POST", f"/attachments/{attachment}/content", b"x" * 11, {"content-type": "text/plain"})
        self.assertEqual((422, "The file is larger than 10 bytes."), (status, body["errors"][0]["detail"]))
        title = {"data": {"type": "session", "attributes": {"mode": "strict", "title": "a title of many characters"}}}
        self.assertEqual(201, self.request("POST", "/sessions", title)[0])


if __name__ == "__main__":
    unittest.main()
