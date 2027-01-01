import json
import threading
import unittest
from typing import ClassVar

from support import REPO

from foreman_fastapi.providers import AnthropicProvider, OpenAIProvider, ProviderError

RECORDINGS = REPO / "packages"


def recorded(path, status=200):
    """A transport that gives a recorded answer, in small chunks, and keeps the request."""
    sent = {}

    def transport(url, headers, body):
        sent.update(url=url, headers=headers, body=json.loads(body))
        data = (RECORDINGS / path).read_bytes()
        return status, (data[i : i + 17] for i in range(0, len(data), 17))

    return transport, sent


REQUEST = {
    "model": "m",
    "system": "Be brief.",
    "messages": [
        {"role": "user", "parts": [{"type": "text", "text": "Weather?"}]},
        {"role": "assistant", "parts": [{"type": "tool-use", "id": "t1", "name": "weather", "arguments": {"city": "X"}}]},
        {"role": "user", "parts": [{"type": "tool-result", "toolCall": "t1", "result": {"c": 3}, "error": None}]},
    ],
    "tools": [{"name": "weather", "description": "The weather.", "inputSchema": {"type": "object"}}],
}


class AnthropicTest(unittest.TestCase):
    def test_a_recorded_tool_use_answer(self):
        transport, sent = recorded("provider-anthropic/recordings/tool-use.sse")
        deltas = []
        answer = AnthropicProvider(api_key="k", transport=transport).chat(REQUEST, threading.Event(), deltas.append)
        self.assertEqual(["I will check."], deltas)
        self.assertEqual(
            [
                {"type": "thinking", "text": "The user wants the weather.", "signature": "EqQBCgIYAhIM"},
                {"type": "text", "text": "I will check."},
                {"type": "tool-use", "id": "toolu_01A", "name": "weather", "arguments": {"city": "Halifax", "units": ["c"]}},
                {"type": "tool-use", "id": "toolu_01B", "name": "time", "arguments": {}},
            ],
            answer["parts"],
        )
        self.assertEqual("tool_use", answer["stopReason"])
        self.assertEqual({"inputTokens": 400, "outputTokens": 89, "cacheReadTokens": 0, "cacheWriteTokens": 0}, answer["usage"])
        self.assertEqual("https://api.anthropic.com/v1/messages", sent["url"])
        self.assertEqual("k", sent["headers"]["x-api-key"])
        body = sent["body"]
        self.assertEqual(("m", "Be brief.", True), (body["model"], body["system"], body["stream"]))
        self.assertEqual(
            {"type": "tool_use", "id": "t1", "name": "weather", "input": {"city": "X"}}, body["messages"][1]["content"][0]
        )
        self.assertEqual("t1", body["messages"][2]["content"][0]["tool_use_id"])
        self.assertEqual({"type": "object"}, body["tools"][0]["input_schema"])

    def test_an_error_event_and_an_error_status(self):
        transport, _ = recorded("provider-anthropic/recordings/overloaded.sse")
        with self.assertRaises(ProviderError):
            AnthropicProvider(api_key="k", transport=transport).chat(REQUEST, threading.Event(), lambda _: None)
        transport, _ = recorded("provider-anthropic/recordings/rate-limit.json", status=429)
        with self.assertRaises(ProviderError) as caught:
            AnthropicProvider(api_key="k", transport=transport).chat(REQUEST, threading.Event(), lambda _: None)
        self.assertEqual(429, caught.exception.status)

    def test_a_cancel_stops_the_stream(self):
        transport, _ = recorded("provider-anthropic/recordings/tool-use.sse")
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(ProviderError) as caught:
            AnthropicProvider(api_key="k", transport=transport).chat(REQUEST, cancel, lambda _: None)
        self.assertEqual("cancelled", caught.exception.code)


class OpenAITest(unittest.TestCase):
    def test_a_recorded_text_answer_with_cache_tokens(self):
        transport, sent = recorded("provider-openai/recordings/text.sse")
        deltas = []
        answer = OpenAIProvider(api_key="k", transport=transport).chat(REQUEST, threading.Event(), deltas.append)
        self.assertEqual(["Hello", " from Montréal."], deltas)
        self.assertEqual([{"type": "text", "text": "Hello from Montréal."}], answer["parts"])
        self.assertEqual(
            {"inputTokens": 1200, "outputTokens": 6, "cacheReadTokens": 1024, "cacheWriteTokens": 0}, answer["usage"]
        )
        self.assertEqual("https://api.openai.com/v1/chat/completions", sent["url"])
        self.assertEqual("Bearer k", sent["headers"]["authorization"])
        messages = sent["body"]["messages"]
        self.assertEqual({"role": "system", "content": "Be brief."}, messages[0])
        self.assertEqual("t1", messages[2]["tool_calls"][0]["id"])
        self.assertEqual({"role": "tool", "tool_call_id": "t1", "content": '{"c": 3}'}, messages[3])
        self.assertEqual("weather", sent["body"]["tools"][0]["function"]["name"])

    def test_a_recorded_tool_calls_answer(self):
        transport, _ = recorded("provider-openai/recordings/tool-calls.sse")
        answer = OpenAIProvider(base_url="http://localhost:11434/v1", transport=transport).chat(
            REQUEST, threading.Event(), lambda _: None
        )
        self.assertEqual(
            [
                {"type": "tool-use", "id": "call_abc", "name": "weather", "arguments": {"city": "Halifax"}},
                {"type": "tool-use", "id": "call_def", "name": "time", "arguments": {}},
            ],
            answer["parts"],
        )
        self.assertEqual("tool_calls", answer["stopReason"])

    def test_an_error_in_the_stream(self):
        transport, _ = recorded("provider-openai/recordings/error-midstream.sse")
        with self.assertRaises(ProviderError):
            OpenAIProvider(api_key="k", transport=transport).chat(REQUEST, threading.Event(), lambda _: None)


class ProviderForTest(unittest.TestCase):
    def test_the_provider_of_an_agent_takes_its_key_from_the_vault(self):
        from foreman_fastapi.providers import provider_for
        from foreman_fastapi.vault import Vault

        vault = Vault(key=bytes(32))
        vault.put("anthropic", "sk-a")
        choose = provider_for(vault)
        record = {"attributes": {"kind": "anthropic", "baseUrl": None, "credentialRef": "vault:anthropic"}}
        provider = choose({}, record)
        self.assertEqual((AnthropicProvider, "sk-a"), (type(provider), provider.api_key))
        local = choose({}, {"attributes": {"kind": "ollama", "baseUrl": "http://localhost:11434/v1", "credentialRef": None}})
        self.assertEqual((OpenAIProvider, None, "http://localhost:11434/v1"), (type(local), local.api_key, local.base_url))
        with self.assertRaises(ProviderError):
            choose({}, None)
        with self.assertRaises(ProviderError):
            choose({}, {"attributes": {"kind": "webllm", "baseUrl": None, "credentialRef": None}})


def _stream(*events, end="\n\n"):
    """A transport that gives the events, each with `end` after it."""
    data = "".join(f"data: {event if isinstance(event, str) else json.dumps(event)}{end}" for event in events).encode()
    return lambda url, headers, body: (200, (data[i : i + 7] for i in range(0, len(data), 7)))


class CutAnswerTest(unittest.TestCase):
    START: ClassVar = {"type": "message_start", "message": {"usage": {"input_tokens": 1}}}
    TOOL: ClassVar = {
        "type": "content_block_start",
        "index": 0,
        "content_block": {"type": "tool_use", "id": "t1", "name": "remove"},
    }
    STOP: ClassVar = {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 2}}

    def anthropic(self, *events, **options):
        return AnthropicProvider(transport=_stream(self.START, *events, **options)).chat(
            REQUEST, threading.Event(), lambda _: None
        )

    def openai(self, *events, **options):
        return OpenAIProvider(transport=_stream(*events, **options)).chat(REQUEST, threading.Event(), lambda _: None)

    @staticmethod
    def json_delta(text):
        return {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": text}}

    @staticmethod
    def choice(finish=None, **delta):
        return {"choices": [{"delta": delta, "finish_reason": finish}]}

    @staticmethod
    def call(arguments):
        return {"tool_calls": [{"index": 0, "id": "t1", "function": {"name": "remove", "arguments": arguments}}]}

    def test_an_answer_that_ends_before_its_stop_is_an_error(self):
        with self.assertRaisesRegex(ProviderError, "ended the answer too early"):
            self.anthropic(self.TOOL, self.json_delta('{"path"'))
        with self.assertRaisesRegex(ProviderError, "ended the answer too early"):
            self.openai(self.choice(content="Half"))
        self.assertEqual("Hi", self.openai(self.choice(content="Hi"), "[DONE]")["parts"][0]["text"])
        self.assertEqual("Hi", self.openai(self.choice("stop", content="Hi"))["parts"][0]["text"])
        self.assertEqual([], self.anthropic({"type": "message_stop"})["parts"])

    def test_tool_arguments_that_are_not_an_object_are_an_error(self):
        message = "The arguments of the tool remove are not a JSON object."
        stop = {"type": "content_block_stop", "index": 0}
        for text in ('{"path"', "[1]"):
            with self.assertRaises(ProviderError) as raised:
                self.anthropic(self.TOOL, self.json_delta(text), stop, self.STOP)
            self.assertEqual(message, str(raised.exception))
            with self.assertRaises(ProviderError) as raised:
                self.openai(self.choice("length", **self.call(text)))
            self.assertEqual(message, str(raised.exception))
        part = self.anthropic(self.TOOL, self.json_delta('{"a": 1}'), stop, self.STOP)["parts"][0]
        self.assertEqual({"a": 1}, part["arguments"])
        self.assertEqual({}, self.openai(self.choice("tool_calls", **self.call("")))["parts"][0]["arguments"])

    def test_a_call_with_no_arguments_in_an_answer_that_can_be_cut_is_an_error(self):
        message = "The answer stopped before the arguments of the tool remove."
        block_stop = {"type": "content_block_stop", "index": 0}
        end = {"type": "message_stop"}

        def stop_for(reason):
            return {"type": "message_delta", "delta": {"stop_reason": reason}}

        for reason in ("max_tokens", "model_context_window_exceeded", "refusal", "stop_sequence", "new", None):
            for pieces in ([], [self.json_delta("")]):
                with self.subTest(provider="anthropic", reason=reason, pieces=len(pieces)):
                    with self.assertRaises(ProviderError) as raised:
                        self.anthropic(self.TOOL, *pieces, block_stop, stop_for(reason), end)
                    self.assertEqual(message, str(raised.exception))
        for reason in ("length", "content_filter", "error", "abort", "new", None):
            with self.subTest(provider="openai", reason=reason):
                with self.assertRaises(ProviderError) as raised:
                    self.openai(self.choice(**self.call("")), self.choice(reason), "[DONE]")
                self.assertEqual(message, str(raised.exception))
        for reason in ("tool_use", "end_turn", "pause_turn"):
            self.assertEqual({}, self.anthropic(self.TOOL, block_stop, stop_for(reason), end)["parts"][0]["arguments"])
        for reason in ("stop", "tool_calls", "function_call", "eos"):
            self.assertEqual({}, self.openai(self.choice(reason, **self.call("")))["parts"][0]["arguments"])

    def test_the_arguments_of_a_cut_answer_that_are_complete_stay(self):
        text = {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": "Then"}}
        cut = {"type": "message_delta", "delta": {"stop_reason": "max_tokens"}}
        self.assertEqual({}, self.anthropic(self.TOOL, text, cut)["parts"][0]["arguments"])
        self.assertEqual({"a": 1}, self.anthropic(self.TOOL, self.json_delta('{"a": 1}'), cut)["parts"][0]["arguments"])
        self.assertEqual({"a": 1}, self.openai(self.choice("length", **self.call('{"a": 1}')))["parts"][0]["arguments"])

    def test_cut_arguments_with_no_stop_of_their_block_are_an_error(self):
        with self.assertRaisesRegex(ProviderError, "are not a JSON object"):
            self.anthropic(self.TOOL, self.json_delta('{"path"'), self.STOP)

    def test_the_lines_of_an_event_can_end_with_crlf(self):
        answer = self.openai(self.choice(content="a"), self.choice("stop", content="b"), "[DONE]", end="\r\n\r\n")
        self.assertEqual("ab", answer["parts"][0]["text"])
