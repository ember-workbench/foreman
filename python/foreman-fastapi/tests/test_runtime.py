"""The built-in agent runtime through the API (ADR 0130)."""

import copy
import json
import threading
import unittest

from fastapi.testclient import TestClient
from support import REPO

from foreman_fastapi import Foreman, RateLimiter, Resources
from foreman_fastapi.providers import AnthropicProvider, ProviderError

MEDIA = "application/vnd.api+json"
ZERO = {"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0}


def _ref(type_, id):
    return {"data": {"type": type_, "id": id}}


class Scripted:
    """A provider that gives the answers of a list, one for each call, and keeps the requests."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.requests = []

    def chat(self, request, cancel, on_text):
        self.requests.append(copy.deepcopy(request))
        answer = self.answers.pop(0)
        if answer == "wait":
            cancel.wait()
            raise ProviderError("The turn was stopped.", code="cancelled")
        if isinstance(answer, Exception):
            raise answer
        for part in answer:
            if part["type"] == "text":
                on_text(part["text"])
        return {"parts": answer, "stopReason": "end", "usage": {**ZERO, "inputTokens": 10, "outputTokens": 5}}


TEXT = [{"type": "text", "text": "ok"}]


def use(name, id="u1", arguments=None):
    return [{"type": "tool-use", "id": id, "name": name, "arguments": arguments or {}}]


class RuntimeTest(unittest.TestCase):
    def setup(self, answers, **options):
        self.provider = Scripted(answers)
        self.events = []
        self.answers = []
        self.foreman = Foreman(
            authenticate={"t": {"id": "u1"}}.get,
            resources=Resources(),
            rate_limiter=RateLimiter(per_user={"capacity": 1000, "refill_per_second": 1}),
            provider_for=lambda agent, provider: self.provider,
            prices={"m": {"input": 1_000_000, "output": 2_000_000}},
            on_answer=lambda approval, approved: self.answers.append(approved),
            **options,
        )
        self.foreman.bridge.on_event(self.events.append)
        self.addCleanup(self.foreman.runtime.shutdown)
        self.client = TestClient(self.foreman.app())

    def request(self, method, path, body=None, headers=None):
        sent = {"accept": MEDIA, "authorization": "Bearer t", **({"content-type": MEDIA} if body is not None else {})}
        sent.update(headers or {})
        content = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
        response = self.client.request(method, path, content=content, headers=sent)
        return response.status_code, response.headers, response.json() if response.content else None

    def make(self, type_, attributes, relationships=None):
        data = {"type": type_, "attributes": attributes, **({"relationships": relationships} if relationships else {})}
        status, _, body = self.request("POST", f"/foreman/{type_}s", {"data": data})
        self.assertEqual(201, status, body)
        return body["data"]

    def get(self, type_, id):
        return self.request("GET", f"/foreman/{type_}s/{id}")[2]["data"]

    def listed(self, plural, **filter):
        query = "&".join(f"filter[{k}]={v}" for k, v in filter.items())
        return self.request("GET", f"/foreman/{plural}?{query}")[2]["data"]

    def agent_turn(self, tools=(), budget=None, extra=None, agents=None):
        session = self.make("session", {"mode": "strict"}, {"budget": _ref("budget", budget)} if budget else None)
        tool_refs = {"tools": {"data": [{"type": "tool", "id": t} for t in tools]}} if tools else None
        agent = self.make("agent", {"name": f"a{len(self.listed('agents'))}", "kind": "loop", "model": "m"}, tool_refs)
        relationships = {"session": _ref("session", session["id"])}
        if agents:
            relationships["agents"] = {"data": [{"type": "agent", "id": a} for a in [agent["id"], *agents]]}
        data = {"type": "turn", "attributes": {"author": "agent", "authorId": agent["id"], **(extra or {})}}
        status, headers, body = self.request("POST", "/foreman/turns", {"data": {**data, "relationships": relationships}})
        return session, agent, status, headers, body

    def wait(self):
        self.foreman.runtime.wait(5)

    def test_a_turn_writes_the_message_the_usage_and_the_cost(self):
        self.setup([[{"type": "thinking", "text": "hm", "signature": "s"}, *TEXT]])
        session, _, status, _, body = self.agent_turn()
        self.assertEqual(201, status)
        self.wait()
        turn = self.get("turn", body["data"]["id"])["attributes"]
        self.assertEqual("done", turn["state"])
        self.assertIsNotNone(turn["startedAt"])
        self.assertIsNotNone(turn["endedAt"])
        self.assertEqual(({**ZERO, "inputTokens": 10, "outputTokens": 5}, 20), (turn["usage"], turn["costUsd"]))
        attributes = self.get("session", session["id"])["attributes"]
        self.assertEqual(("idle", 10, 20), (attributes["state"], attributes["usage"]["inputTokens"], attributes["costUsd"]))
        [message] = self.listed("messages", turn=body["data"]["id"])
        self.assertEqual(["thinking", "text"], [p["type"] for p in message["attributes"]["parts"]])
        self.assertIn("token.delta", [e["type"] for e in self.events])
        machine = [(e["machine"], e["event"]) for e in self.events if e["type"] == "machine"]
        self.assertEqual([("session", "submit"), ("turn", "stream"), ("turn", "finish"), ("session", "agentDone")], machine)

    def test_an_auto_tool_runs_and_its_result_goes_back_to_the_model(self):
        self.setup([use("add", arguments={"a": 1}), TEXT], tools={"add": lambda args: args["a"] + 1})
        tool = self.make("tool", {"name": "add", "approval": "auto"})
        _, _, _, _, body = self.agent_turn([tool["id"]])
        self.wait()
        [call] = self.listed("tool-calls", turn=body["data"]["id"])
        self.assertEqual(("succeeded", 2), (call["attributes"]["state"], call["attributes"]["result"]))
        last = self.provider.requests[1]["messages"][-1]
        self.assertEqual({"type": "tool-result", "toolCall": "u1", "result": 2, "error": None}, last["parts"][0])
        # The stored messages name the tool-call resource, so a client can match the result.
        stored = self.listed("messages", turn=body["data"]["id"])
        self.assertEqual({"type": "tool-call", "toolCall": call["id"]}, stored[0]["attributes"]["parts"][0])
        self.assertEqual(("tool", call["id"]), (stored[1]["attributes"]["role"], stored[1]["attributes"]["parts"][0]["toolCall"]))
        self.assertEqual("done", self.get("turn", body["data"]["id"])["attributes"]["state"])

    def test_a_tool_error_and_a_denied_tool(self):
        def broken(_):
            raise RuntimeError("boom")

        self.setup([use("broken", "c1") + use("no", "c2"), TEXT], tools={"broken": broken})
        broken_tool = self.make("tool", {"name": "broken", "approval": "auto"})
        denied = self.make("tool", {"name": "no", "approval": "deny"})
        _, _, _, _, body = self.agent_turn([broken_tool["id"], denied["id"]])
        self.wait()
        states = {
            c["attributes"]["name"]: (c["attributes"]["state"], c["attributes"]["error"])
            for c in self.listed("tool-calls", turn=body["data"]["id"])
        }
        self.assertEqual(("failed", "boom"), states["broken"])
        self.assertEqual("denied", states["no"][0])
        self.assertEqual("done", self.get("turn", body["data"]["id"])["attributes"]["state"])

    def test_bad_arguments_fail_the_call_before_the_approval(self):
        runs = []
        self.setup([use("find", arguments={"q": 7}), TEXT], tools={"find": runs.append})
        schema = {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]}
        tool = self.make("tool", {"name": "find", "approval": "ask", "inputSchema": schema})
        _, _, _, _, body = self.agent_turn([tool["id"]])
        self.wait()
        error = "The arguments of the tool find are not valid: /q must be string. Correct the arguments and call the tool again."
        [call] = self.listed("tool-calls", turn=body["data"]["id"])
        self.assertEqual(("failed", error), (call["attributes"]["state"], call["attributes"]["error"]))
        self.assertEqual([], runs)
        self.assertEqual([], self.listed("approvals", turn=body["data"]["id"]))
        last = self.provider.requests[1]["messages"][-1]
        self.assertEqual({"type": "tool-result", "toolCall": "u1", "result": None, "error": error}, last["parts"][0])
        self.assertEqual("done", self.get("turn", body["data"]["id"])["attributes"]["state"])

    def answer(self, turn_id, approve):
        for _ in range(500):
            approvals = self.listed("approvals", turn=turn_id)
            if approvals and self.get("turn", turn_id)["attributes"]["state"] == "awaitingHuman":
                break
            threading.Event().wait(0.01)
        [approval] = approvals
        self.assertEqual("approval", self.get("turn", turn_id)["attributes"]["humanKind"])
        status, _, _ = self.request(
            "PATCH",
            f"/foreman/approvals/{approval['id']}",
            {"data": {"type": "approval", "id": approval["id"], "attributes": {"answer": "approve" if approve else "deny"}}},
        )
        self.assertEqual(200, status)
        self.wait()
        return approval

    def test_the_next_turn_gets_the_thinking_the_tool_calls_and_the_results(self):
        recordings = REPO / "packages" / "provider-anthropic" / "recordings"
        answers = [recordings / "tool-use.sse", recordings / "text.sse", recordings / "text.sse"]
        bodies = []

        def transport(url, headers, body):
            bodies.append(json.loads(body))
            data = answers.pop(0).read_bytes()
            return 200, (data[i : i + 17] for i in range(0, len(data), 17))

        self.setup([], tools={"weather": lambda _: "Cold", "time": lambda _: "10:00"})
        self.provider = AnthropicProvider(api_key="k", transport=transport)
        tools = [self.make("tool", {"name": name, "approval": "auto"})["id"] for name in ("weather", "time")]
        session, agent, _, _, first = self.agent_turn(tools)
        self.wait()
        calls = {c["attributes"]["name"]: c["id"] for c in self.listed("tool-calls", turn=first["data"]["id"])}
        relationships = {"session": _ref("session", session["id"])}
        data = {"type": "turn", "attributes": {"author": "agent", "authorId": agent["id"]}, "relationships": relationships}
        self.assertEqual(201, self.request("POST", "/foreman/turns", {"data": data})[0])
        self.wait()
        thinking = {"type": "thinking", "thinking": "The user wants the weather.", "signature": "EqQBCgIYAhIM"}
        weather = {"type": "tool_use", "id": calls["weather"], "name": "weather", "input": {"city": "Halifax", "units": ["c"]}}
        time = {"type": "tool_use", "id": calls["time"], "name": "time", "input": {}}
        self.assertEqual(
            [
                {"role": "assistant", "content": [thinking, {"type": "text", "text": "I will check."}, weather, time]},
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": calls["weather"], "content": '"Cold"'},
                        {"type": "tool_result", "tool_use_id": calls["time"], "content": '"10:00"'},
                    ],
                },
                {"role": "assistant", "content": [{"type": "text", "text": "Hello there, Montréal."}]},
            ],
            bodies[2]["messages"],
        )

    def test_the_next_turn_leaves_out_a_call_with_no_result(self):
        self.setup([[{"type": "text", "text": "Wait."}, *use("ask")], TEXT], tools={"ask": lambda _: "ok"})
        tool = self.make("tool", {"name": "ask", "approval": "ask"})
        session, agent, _, _, first = self.agent_turn([tool["id"]])
        self.wait_for(lambda: self.listed("approvals"))
        self.assertEqual(200, self.request("POST", f"/foreman/turns/{first['data']['id']}/stop")[0])
        self.wait()
        relationships = {"session": _ref("session", session["id"])}
        data = {"type": "turn", "attributes": {"author": "agent", "authorId": agent["id"]}, "relationships": relationships}
        self.assertEqual(201, self.request("POST", "/foreman/turns", {"data": data})[0])
        self.wait()
        self.assertEqual(
            [{"role": "assistant", "parts": [{"type": "text", "text": "Wait."}]}], self.provider.requests[1]["messages"]
        )

    def wait_for(self, check):
        for _ in range(200):
            if check():
                return
            threading.Event().wait(0.01)
        self.fail("The check did not become true.")

    def test_an_approval_resumes_the_tool_call(self):
        self.setup([use("ask"), TEXT], tools={"ask": lambda _: "ok"})
        tool = self.make("tool", {"name": "ask", "approval": "ask"})
        _, _, _, _, body = self.agent_turn([tool["id"]])
        approval = self.answer(body["data"]["id"], True)
        [call] = self.listed("tool-calls", turn=body["data"]["id"])
        self.assertEqual(("succeeded", "ok"), (call["attributes"]["state"], call["attributes"]["result"]))
        self.assertEqual("done", self.get("turn", body["data"]["id"])["attributes"]["state"])
        resume = [e for e in self.events if e["type"] == "tool.resume"]
        self.assertEqual([(call["id"], approval["id"], True)], [(e["toolCall"], e["approval"], e["approved"]) for e in resume])
        self.assertEqual([True], self.answers)

    def test_an_approval_after_a_restart_runs_the_tool_and_ends_the_turn(self):
        # ADR 0109, as ADR 0124 on the Node server: no run of this process waits for the answer.
        self.setup([use("ask")], tools={"ask": lambda _: "ok"})
        tool = self.make("tool", {"name": "ask", "approval": "ask"})
        session, _, _, _, body = self.agent_turn([tool["id"]])
        turn_id = body["data"]["id"]
        self.wait_for(lambda: self.get("turn", turn_id)["attributes"]["state"] == "awaitingHuman")
        [approval] = self.listed("approvals", turn=turn_id)
        restarted = Foreman(
            authenticate={"t": {"id": "u1"}}.get,
            resources=self.foreman.resources,
            provider_for=lambda agent, provider: self.provider,
            tools={"ask": lambda _: "ok"},
        )
        self.addCleanup(restarted.runtime.shutdown)
        self.client = TestClient(restarted.app())
        answer = {"data": {"type": "approval", "id": approval["id"], "attributes": {"answer": "approve"}}}
        self.assertEqual(200, self.request("PATCH", f"/foreman/approvals/{approval['id']}", answer)[0])
        [call] = self.listed("tool-calls", turn=turn_id)
        self.assertEqual(("succeeded", "ok"), (call["attributes"]["state"], call["attributes"]["result"]))
        turn = self.get("turn", turn_id)["attributes"]
        self.assertEqual("error", turn["state"])
        self.assertIsNotNone(turn["endedAt"])
        self.assertEqual("idle", self.get("session", session["id"])["attributes"]["state"])
        # The result is in the history, so the next turn gives the model the call and its result.
        tool_messages = [m for m in self.listed("messages", turn=turn_id) if m["attributes"]["role"] == "tool"]
        self.assertEqual([call["id"]], [p["toolCall"] for m in tool_messages for p in m["attributes"]["parts"]])

    def restart_and_answer(self, handler, answer):
        """Starts a turn that waits for an approval, restarts the server and answers the approval."""
        self.setup([use("ask")], tools={"ask": lambda _: "ok"})
        tool = self.make("tool", {"name": "ask", "approval": "ask"})
        _, _, _, _, body = self.agent_turn([tool["id"]])
        turn_id = body["data"]["id"]
        self.wait_for(lambda: self.get("turn", turn_id)["attributes"]["state"] == "awaitingHuman")
        [approval] = self.listed("approvals", turn=turn_id)
        restarted = Foreman(
            authenticate={"t": {"id": "u1"}}.get,
            resources=self.foreman.resources,
            provider_for=lambda agent, provider: self.provider,
            tools={"ask": handler},
        )
        self.addCleanup(restarted.runtime.shutdown)
        self.client = TestClient(restarted.app())
        body = {"data": {"type": "approval", "id": approval["id"], "attributes": {"answer": answer}}}
        self.assertEqual(200, self.request("PATCH", f"/foreman/approvals/{approval['id']}", body)[0])
        [call] = self.listed("tool-calls", turn=turn_id)
        tool_messages = [m for m in self.listed("messages", turn=turn_id) if m["attributes"]["role"] == "tool"]
        [result] = [p for m in tool_messages for p in m["attributes"]["parts"]]
        return turn_id, call["attributes"], result

    def test_an_answer_that_nothing_waits_for_changes_nothing(self):
        self.setup([])
        runtime = self.foreman.runtime
        runtime.resume("missing", True)
        session = self.make("session", {"mode": "strict"})
        turn = self.foreman.resources.insert(
            "turn",
            {"attributes": {"author": "agent", "authorId": "a"}, "relationships": {"session": _ref("session", session["id"])}},
        )
        on_turn = {"turn": _ref("turn", turn["id"])}
        call = self.foreman.resources.insert("tool-call", {"attributes": {"name": "echo"}, "relationships": on_turn})
        approval = self.foreman.resources.insert(
            "approval",
            {
                "attributes": {"kind": "approval", "prompt": "Run it?"},
                "relationships": {**on_turn, "toolCall": _ref("tool-call", call["id"])},
            },
        )
        runtime.resume(approval["id"], True)
        self.assertEqual("proposed", self.get("tool-call", call["id"])["attributes"]["state"])
        self.assertEqual("pending", self.get("turn", turn["id"])["attributes"]["state"])
        self.foreman.resources.patch("turn", turn["id"], {"state": "error"})
        self.foreman.resources.patch("tool-call", call["id"], {"state": "awaitingApproval"})
        runtime.resume(approval["id"], True)
        self.assertEqual("awaitingApproval", self.get("tool-call", call["id"])["attributes"]["state"])

    def test_a_denial_after_a_restart_denies_the_call_and_ends_the_turn(self):
        turn_id, call, result = self.restart_and_answer(lambda _: "ok", "deny")
        self.assertEqual("denied", call["state"])
        self.assertEqual((None, "The user denied the tool call."), (result["result"], result["error"]))
        self.assertEqual("error", self.get("turn", turn_id)["attributes"]["state"])

    def test_a_tool_error_after_a_restart_goes_to_the_history(self):
        def broken(_):
            raise RuntimeError("it broke")

        turn_id, call, result = self.restart_and_answer(broken, "approve")
        self.assertEqual("failed", call["state"])
        self.assertEqual((None, "it broke"), (result["result"], result["error"]))
        self.assertEqual("error", self.get("turn", turn_id)["attributes"]["state"])

    def test_a_denial_denies_the_tool_call(self):
        self.setup([use("ask"), TEXT], tools={"ask": lambda _: "ok"})
        tool = self.make("tool", {"name": "ask", "approval": "ask"})
        _, _, _, _, body = self.agent_turn([tool["id"]])
        self.answer(body["data"]["id"], False)
        [call] = self.listed("tool-calls", turn=body["data"]["id"])
        self.assertEqual("denied", call["attributes"]["state"])
        resume = next(e for e in self.events if e["type"] == "tool.resume")
        self.assertEqual((False, "The user denied the tool call."), (resume["approved"], resume["reason"]))

    def test_a_stop_cancels_the_turn_and_the_session_goes_idle(self):
        self.setup(["wait"])
        session, _, _, _, body = self.agent_turn()
        turn_id = body["data"]["id"]
        status, _, data = self.request("POST", f"/foreman/turns/{turn_id}/stop")
        self.assertEqual((200, "cancelled"), (status, data["data"]["attributes"]["state"]))
        self.assertIsNotNone(data["data"]["attributes"]["endedAt"])
        self.wait()
        self.assertEqual("idle", self.get("session", session["id"])["attributes"]["state"])
        self.assertEqual("cancelled", self.get("turn", turn_id)["attributes"]["state"])
        status, _, again = self.request("POST", f"/foreman/turns/{turn_id}/stop")
        self.assertEqual((200, data["data"]["attributes"]["endedAt"]), (status, again["data"]["attributes"]["endedAt"]))
        self.assertEqual(404, self.request("POST", "/foreman/turns/nope/stop")[0])

    def test_a_stop_cancels_a_tool_call_that_waits_for_an_approval(self):
        self.setup([use("ask")], tools={"ask": lambda _: "ok"})
        tool = self.make("tool", {"name": "ask", "approval": "ask"})
        _, _, _, _, body = self.agent_turn([tool["id"]])
        turn_id = body["data"]["id"]
        while not self.listed("approvals", turn=turn_id):
            threading.Event().wait(0.01)
        self.request("POST", f"/foreman/turns/{turn_id}/stop")
        self.wait()
        [call] = self.listed("tool-calls", turn=turn_id)
        self.assertEqual("cancelled", call["attributes"]["state"])

    def test_a_busy_session_refuses_a_new_turn(self):
        self.setup(["wait"])
        session, agent, _, _, body = self.agent_turn()
        for author, author_id in (("agent", agent["id"]), ("user", "u1")):
            data = {"type": "turn", "attributes": {"author": author, "authorId": author_id}}
            status, _, error = self.request(
                "POST", "/foreman/turns", {"data": {**data, "relationships": {"session": _ref("session", session["id"])}}}
            )
            self.assertEqual((409, "session-busy"), (status, error["errors"][0]["code"]))
        self.request("POST", f"/foreman/turns/{body['data']['id']}/stop")

    def test_a_spent_budget_refuses_an_agent_turn(self):
        self.setup([TEXT])
        budget = self.make("budget", {"scope": "session", "maxSteps": 0})
        _, _, status, headers, body = self.agent_turn(budget=budget["id"])
        self.assertEqual((429, "budget-exceeded"), (status, body["errors"][0]["code"]))
        self.assertNotIn("retry-after", headers)

    def test_a_budget_ends_a_turn_that_spends_it(self):
        self.setup([use("add"), TEXT], tools={"add": lambda _: 1})
        tool = self.make("tool", {"name": "add", "approval": "auto"})
        budget = self.make("budget", {"scope": "session", "maxSteps": 1})
        _, _, _, _, body = self.agent_turn([tool["id"]], budget=budget["id"])
        self.wait()
        self.assertEqual("error", self.get("turn", body["data"]["id"])["attributes"]["state"])
        used = self.get("budget", budget["id"])["attributes"]["used"]
        self.assertEqual((1, 10, 20), (used["steps"], used["inputTokens"], used["costUsd"]))

    def test_a_budget_timeout_fails_the_turn(self):
        self.setup(["wait"])
        budget = self.make("budget", {"scope": "session", "timeoutMs": 10})
        session, _, _, _, body = self.agent_turn(budget=budget["id"])
        self.wait()
        self.assertEqual("error", self.get("turn", body["data"]["id"])["attributes"]["state"])
        self.assertEqual("idle", self.get("session", session["id"])["attributes"]["state"])

    def test_a_multi_agent_turn_runs_each_agent_in_order(self):
        self.setup([TEXT, TEXT])
        second = self.make("agent", {"name": "second", "kind": "loop", "model": "m"})
        session, _, status, _, body = self.agent_turn(agents=[second["id"]], extra={"mode": "round-robin"})
        self.assertEqual(201, status)
        self.wait()
        first, other = self.listed("turns", session=session["id"])
        self.assertEqual(body["data"]["id"], first["id"])
        self.assertEqual((second["id"], "done"), (other["attributes"]["authorId"], other["attributes"]["state"]))
        self.assertEqual(first["id"], other["relationships"]["parent"]["data"]["id"])
        attributes = self.get("session", session["id"])["attributes"]
        self.assertEqual(("idle", "round-robin"), (attributes["state"], attributes["mode"]))

    def test_a_provider_error_fails_the_turn(self):
        self.setup([ProviderError("down", status=500)])
        session, _, _, _, body = self.agent_turn()
        self.wait()
        self.assertEqual("error", self.get("turn", body["data"]["id"])["attributes"]["state"])
        self.assertEqual("idle", self.get("session", session["id"])["attributes"]["state"])

    def test_a_webhook_tool_and_a_client_tool(self):
        calls = []

        class Hooks:
            def call(self, url, payload):
                calls.append((url, payload))
                return {"rows": 2}

        self.setup([use("hook", "c1") + use("browser", "c2"), TEXT], webhooks=Hooks())
        self.foreman.bridge.request_client_tool = lambda session_id, call, timeout: {"ok": True, "result": "seen"}
        hook = self.make("tool", {"name": "hook", "approval": "auto", "execution": "webhook", "webhookUrl": "https://h.test/x"})
        browser = self.make("tool", {"name": "browser", "approval": "auto", "execution": "client"})
        session, _, _, _, body = self.agent_turn([hook["id"], browser["id"]])
        self.wait()
        listed = self.listed("tool-calls", turn=body["data"]["id"])
        results = {c["attributes"]["name"]: c["attributes"]["result"] for c in listed}
        self.assertEqual({"hook": {"rows": 2}, "browser": "seen"}, results)
        self.assertEqual("https://h.test/x", calls[0][0])
        # The body of the Node server (ADR 0194).
        hook_call = next(c["id"] for c in listed if c["attributes"]["name"] == "hook")
        expected = {"session": session["id"], "turn": body["data"]["id"], "toolCall": hook_call, "name": "hook", "arguments": {}}
        self.assertEqual(expected, calls[0][1])


class RoutesTest(unittest.TestCase):
    def setUp(self):
        foreman = Foreman(authenticate={"t": {"id": "u1"}}.get, max_attachment_bytes=10)
        self.client = TestClient(foreman.app())

    def request(self, method, path, content=None, headers=None):
        sent = {"accept": MEDIA, "authorization": "Bearer t", **(headers or {})}
        return self.client.request(method, path, content=content, headers=sent)

    def test_whoami(self):
        response = self.request("GET", "/foreman/whoami")
        self.assertEqual((200, {"data": {"type": "principal", "id": "u1"}}), (response.status_code, response.json()))
        self.assertEqual(401, self.client.get("/foreman/whoami").status_code)

    def test_an_attachment_takes_its_content_one_time(self):
        session = self.request(
            "POST",
            "/foreman/sessions",
            json.dumps({"data": {"type": "session", "attributes": {"mode": "strict"}}}),
            {"content-type": MEDIA},
        ).json()["data"]
        body = {
            "data": {
                "type": "attachment",
                "attributes": {"name": "a.txt", "mediaType": "text/plain"},
                "relationships": {"session": _ref("session", session["id"])},
            }
        }
        attachment = self.request("POST", "/foreman/attachments", json.dumps(body), {"content-type": MEDIA}).json()["data"]
        path = f"/foreman/attachments/{attachment['id']}/content"
        self.assertEqual(404, self.request("GET", path).status_code)
        answer = self.request("POST", path, b"hello", {"content-type": "text/plain"})
        self.assertEqual(200, answer.status_code)
        self.assertEqual((5, path), (answer.json()["data"]["attributes"]["size"], answer.json()["data"]["attributes"]["url"]))
        read = self.request("GET", path)
        self.assertEqual((200, b"hello"), (read.status_code, read.content))
        self.assertTrue(read.headers["content-type"].startswith("text/plain"))
        self.assertEqual(409, self.request("POST", path, b"again", {"content-type": "text/plain"}).status_code)

    def test_an_attachment_larger_than_the_limit_gets_422(self):
        session = self.request(
            "POST",
            "/foreman/sessions",
            json.dumps({"data": {"type": "session", "attributes": {"mode": "strict"}}}),
            {"content-type": MEDIA},
        ).json()["data"]
        body = {
            "data": {
                "type": "attachment",
                "attributes": {"name": "a", "mediaType": "text/plain"},
                "relationships": {"session": _ref("session", session["id"])},
            }
        }
        attachment = self.request("POST", "/foreman/attachments", json.dumps(body), {"content-type": MEDIA}).json()["data"]
        response = self.request(
            "POST", f"/foreman/attachments/{attachment['id']}/content", b"x" * 11, {"content-type": "text/plain"}
        )
        self.assertEqual((422, "invalid"), (response.status_code, response.json()["errors"][0]["code"]))
        self.assertEqual(404, self.request("GET", "/foreman/attachments/nope/content").status_code)
