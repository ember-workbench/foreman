"""The spans with the real OpenTelemetry API and SDK, and an exporter in memory (ADR 0065)."""

import unittest

from fastapi.testclient import TestClient
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode

from foreman_fastapi import Foreman

MEDIA = "application/vnd.api+json"
ZERO = {"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0}


class Model:
    def __init__(self):
        self.calls = 0

    def chat(self, request, cancel, on_text):
        self.calls += 1
        parts = (
            [{"type": "tool-use", "id": "t1", "name": "add", "arguments": {}}]
            if self.calls == 1
            else [{"type": "text", "text": "ok"}]
        )
        return {"parts": parts, "stopReason": "end", "usage": {**ZERO, "inputTokens": 7, "outputTokens": 3}}


class OtelTest(unittest.TestCase):
    def setUp(self):
        self.exporter = InMemorySpanExporter()
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(self.exporter))
        self.foreman = Foreman(
            authenticate={"t": {"id": "u1"}}.get,
            tracer=provider.get_tracer("foreman-fastapi"),
            provider_for=lambda agent, record: Model(),
            tools={"add": lambda _: 2},
        )
        self.addCleanup(self.foreman.runtime.shutdown)
        self.client = TestClient(self.foreman.app())

    def post(self, plural, data):
        headers = {"authorization": "Bearer t", "content-type": MEDIA, "accept": MEDIA}
        response = self.client.post(f"/foreman/{plural}", json={"data": data}, headers=headers)
        self.assertEqual(201, response.status_code, response.text)
        return response.json()["data"]

    def spans(self, name):
        return [span for span in self.exporter.get_finished_spans() if span.name == name]

    def test_the_server_span_of_a_request(self):
        self.client.get("/foreman/sessions/nope", headers={"authorization": "Bearer t"})
        [span] = self.spans("GET /foreman/sessions/{id}")
        self.assertEqual(SpanKind.SERVER, span.kind)
        self.assertEqual(404, span.attributes["http.response.status_code"])
        self.assertEqual("session", span.attributes["foreman.resource.type"])

    def test_the_spans_of_an_agent_turn(self):
        session = self.post("sessions", {"type": "session", "attributes": {"mode": "strict"}})
        tool = self.post("tools", {"type": "tool", "attributes": {"name": "add", "approval": "auto"}})
        tools = {"tools": {"data": [{"type": "tool", "id": tool["id"]}]}}
        agent = self.post(
            "agents", {"type": "agent", "attributes": {"name": "bot", "kind": "loop", "model": "m"}, "relationships": tools}
        )
        session_ref = {"session": {"data": {"type": "session", "id": session["id"]}}}
        turn = self.post(
            "turns", {"type": "turn", "attributes": {"author": "agent", "authorId": agent["id"]}, "relationships": session_ref}
        )
        self.foreman.runtime.wait(5)
        [invoke] = self.spans("invoke_agent bot")
        self.assertEqual("done", invoke.attributes["foreman.turn.state"])
        self.assertEqual(
            (turn["id"], session["id"]), (invoke.attributes["foreman.turn.id"], invoke.attributes["gen_ai.conversation.id"])
        )
        chats = self.spans("chat m")
        self.assertEqual(2, len(chats))
        self.assertTrue(all(c.kind == SpanKind.CLIENT and c.parent.span_id == invoke.context.span_id for c in chats))
        self.assertEqual(
            (7, 3), (chats[0].attributes["gen_ai.usage.input_tokens"], chats[0].attributes["gen_ai.usage.output_tokens"])
        )
        [tool_span] = self.spans("execute_tool add")
        self.assertEqual(
            ("add", "server"), (tool_span.attributes["gen_ai.tool.name"], tool_span.attributes["foreman.tool.execution"])
        )
        self.assertEqual(invoke.context.span_id, tool_span.parent.span_id)

    def test_a_failed_span_has_the_error_status(self):
        from foreman_fastapi import telemetry

        tracer = TracerProvider()
        tracer.add_span_processor(SimpleSpanProcessor(self.exporter))
        with self.assertRaises(ValueError), telemetry.span(tracer.get_tracer("t"), "x", "INTERNAL", {}):
            raise ValueError("boom")
        [span] = self.spans("x")
        self.assertEqual((StatusCode.ERROR, "ValueError"), (span.status.status_code, span.attributes["error.type"]))
