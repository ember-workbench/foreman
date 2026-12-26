"""The model providers of the agent loop, over HTTP with server-sent events (ADR 0130).

A provider has `chat(request, cancel, on_text)`. The request has `model`, `system`, `messages`
(each {"role", "parts"}) and `tools` ({"name", "description", "inputSchema"}). The answer is
{"parts", "stopReason", "usage"}. A tool call of the model is the part
{"type": "tool-use", "id", "name", "arguments"}. `on_text` gets each text delta. `cancel` is a
threading.Event: the provider stops between two chunks when it is set.

`transport(url, headers, body)` gives (status, chunks of bytes). The default transport uses
urllib, so the package needs no HTTP library. The tests give the recordings of
packages/provider-*/recordings.
"""

import json
import re
import urllib.error
import urllib.request

# An event ends with an empty line. A line ends with LF or CRLF.
_EVENT_END = re.compile(rb"\r?\n\r?\n")


# The event that `_events` gives for "[DONE]".
DONE = {"type": "[DONE]"}


class ProviderError(Exception):
    """A provider error: an HTTP status, an error event, or a cancel (code "cancelled")."""

    def __init__(self, message, status=None, code="provider-error"):
        super().__init__(message)
        self.status = status
        self.code = code


def urllib_transport(url, headers, body):
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        response = urllib.request.urlopen(request, timeout=600)
    except urllib.error.HTTPError as error:
        return error.code, [error.read()]
    return response.status, iter(lambda: response.read1(65536), b"")


def _data_of(block):
    return "\n".join(line[5:].strip() for line in block.decode("utf-8").splitlines() if line.startswith("data:"))


def _events(chunks, cancel):
    """The `data` of each server-sent event, as parsed JSON. "[DONE]" ends the stream."""
    buffer = b""
    for chunk in chunks:
        if cancel.is_set():
            raise ProviderError("The turn was stopped.", code="cancelled")
        *blocks, buffer = _EVENT_END.split(buffer + chunk)
        for block in blocks:
            data = _data_of(block)
            if data == "[DONE]":
                yield DONE
                return
            if data:
                yield json.loads(data)
    if cancel.is_set():
        raise ProviderError("The turn was stopped.", code="cancelled")


def _arguments(name, text):
    """The arguments of a tool call. A cut answer has a part of the JSON: the tool must not run."""
    try:
        arguments = json.loads(text or "{}")
    except ValueError:
        arguments = None
    if not isinstance(arguments, dict):
        raise ProviderError(f"The arguments of the tool {name} are not a JSON object.")
    return arguments


# The stop reasons of a whole answer. With another reason, or with none, the answer can be cut.
_WHOLE = ("tool_use", "end_turn", "pause_turn", "stop", "tool_calls", "function_call", "eos")


def _check_not_cut(name, text, stop):
    """A call with no arguments looks the same as a call that the end of the answer cut."""
    if not text.strip() and stop not in _WHOLE:
        raise ProviderError(f"The answer stopped before the arguments of the tool {name}.")


def _read(chunks, cancel, stream):
    """Gives each event to the stream, and the answer that the stream made of them."""
    for event in _events(chunks, cancel):
        stream.feed(event)
    if not stream.ended:
        raise ProviderError("The provider ended the answer too early.")
    return stream.result()


def _usage(input_tokens=0, output_tokens=0, cache_read=0, cache_write=0):
    # inputTokens includes the cache tokens (ADR 0015).
    return {
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read,
        "cacheWriteTokens": cache_write,
    }


def _send(transport, url, headers, body):
    status, chunks = transport(url, {"content-type": "application/json", **headers}, json.dumps(body).encode("utf-8"))
    if not 200 <= status < 300:
        text = b"".join(chunks).decode("utf-8", "replace")
        raise ProviderError(f"The provider answered {status}: {text[:500]}", status=status)
    return chunks


def _result_text(part):
    return json.dumps(part.get("error") or part.get("result"))


class AnthropicProvider:
    """The Anthropic Messages API."""

    def __init__(self, api_key=None, base_url=None, transport=None, max_tokens=4096, version="2023-06-01"):
        self.api_key = api_key
        self.base_url = (base_url or "https://api.anthropic.com").rstrip("/")
        self.transport = transport or urllib_transport
        self.max_tokens = max_tokens
        self.version = version

    @staticmethod
    def _block(part):
        kind = part["type"]
        if kind == "text":
            return {"type": "text", "text": part["text"]}
        if kind == "thinking":
            return {"type": "thinking", "thinking": part["text"], "signature": part.get("signature") or ""}
        if kind == "tool-use":
            return {"type": "tool_use", "id": part["id"], "name": part["name"], "input": part["arguments"]}
        if kind == "tool-result":
            block = {"type": "tool_result", "tool_use_id": part["toolCall"], "content": _result_text(part)}
            return {**block, "is_error": True} if part.get("error") else block
        return None

    def _body(self, request):
        body = {
            "model": request["model"],
            "max_tokens": self.max_tokens,
            "stream": True,
            "messages": [
                {"role": m["role"], "content": [b for b in map(self._block, m["parts"]) if b]} for m in request["messages"]
            ],
        }
        if request.get("system"):
            body["system"] = request["system"]
        if request.get("tools"):
            body["tools"] = [
                {"name": t["name"], "description": t.get("description", ""), "input_schema": t["inputSchema"]}
                for t in request["tools"]
            ]
        return body

    def chat(self, request, cancel, on_text):
        headers = {"x-api-key": self.api_key or "", "anthropic-version": self.version}
        chunks = _send(self.transport, f"{self.base_url}/v1/messages", headers, self._body(request))
        return _read(chunks, cancel, _AnthropicStream(on_text))


class _AnthropicStream:
    """The state of one Anthropic answer, built from its server-sent events."""

    def __init__(self, on_text):
        self.on_text = on_text
        self.blocks, self.json_text, self.usage, self.stop = {}, {}, _usage(), None
        self.ended = False

    def feed(self, event):
        handler = getattr(self, "_on_" + str(event.get("type")), None)
        if handler is not None:
            handler(event)

    def result(self):
        for index, text in self.json_text.items():
            block = self.blocks[index]
            if index == max(self.blocks):  # A block that has another one after it is whole.
                _check_not_cut(block["name"], text, self.stop)
            block["arguments"] = _arguments(block["name"], text)
        return {"parts": [self.blocks[i] for i in sorted(self.blocks)], "stopReason": self.stop, "usage": self.usage}

    def _on_message_start(self, event):
        u = event["message"].get("usage", {})
        read, write = u.get("cache_read_input_tokens") or 0, u.get("cache_creation_input_tokens") or 0
        self.usage = _usage(u.get("input_tokens", 0) + read + write, u.get("output_tokens", 0), read, write)

    def _on_content_block_start(self, event):
        block, index = event["content_block"], event["index"]
        if block["type"] == "text":
            self.blocks[index] = {"type": "text", "text": block.get("text", "")}
        elif block["type"] == "thinking":
            self.blocks[index] = {"type": "thinking", "text": "", "signature": ""}
        elif block["type"] == "tool_use":
            self.blocks[index] = {"type": "tool-use", "id": block["id"], "name": block["name"], "arguments": {}}
            self.json_text[index] = ""

    def _on_content_block_delta(self, event):
        index, delta = event["index"], event["delta"]
        part = self.blocks.get(index)
        if delta["type"] == "text_delta":
            part["text"] += delta["text"]
            self.on_text(delta["text"])
        elif delta["type"] == "thinking_delta":
            part["text"] += delta["thinking"]
        elif delta["type"] == "signature_delta":
            part["signature"] += delta["signature"]
        elif delta["type"] == "input_json_delta":
            self.json_text[index] += delta["partial_json"]

    def _on_message_delta(self, event):
        self.stop = event["delta"].get("stop_reason")
        self.ended = self.ended or self.stop is not None
        self.usage["outputTokens"] = event.get("usage", {}).get("output_tokens", self.usage["outputTokens"])

    def _on_message_stop(self, event):
        self.ended = True

    @staticmethod
    def _on_error(event):
        raise ProviderError(event.get("error", {}).get("message", "The provider sent an error."))


class OpenAIProvider:
    """The OpenAI Chat Completions API, also for OpenAI-compatible servers and Ollama."""

    def __init__(self, api_key=None, base_url=None, transport=None):
        self.api_key = api_key
        self.base_url = (base_url or "https://api.openai.com/v1").rstrip("/")
        self.transport = transport or urllib_transport

    @staticmethod
    def _messages(request):
        out = [{"role": "system", "content": request["system"]}] if request.get("system") else []
        for message in request["messages"]:
            out += OpenAIProvider._convert(message)
        return out

    @staticmethod
    def _convert(message):
        """One message of the request as the messages of the Chat Completions API."""
        results = [
            {"role": "tool", "tool_call_id": p["toolCall"], "content": _result_text(p)}
            for p in message["parts"]
            if p["type"] == "tool-result"
        ]
        return OpenAIProvider._spoken(message) + results

    @staticmethod
    def _spoken(message):
        """The message with the text and the tool calls, or [] when it has none."""
        text = "".join(p["text"] for p in message["parts"] if p["type"] == "text")
        calls = [OpenAIProvider._call(p) for p in message["parts"] if p["type"] == "tool-use"]
        if not (text or calls):
            return []
        spoken = {"role": message["role"], "content": text or None}
        return [{**spoken, "tool_calls": calls} if calls else spoken]

    @staticmethod
    def _call(part):
        function = {"name": part["name"], "arguments": json.dumps(part["arguments"])}
        return {"id": part["id"], "type": "function", "function": function}

    def _body(self, request):
        body = {
            "model": request["model"],
            "stream": True,
            "stream_options": {"include_usage": True},
            "messages": self._messages(request),
        }
        if request.get("tools"):
            body["tools"] = [
                {
                    "type": "function",
                    "function": {"name": t["name"], "description": t.get("description", ""), "parameters": t["inputSchema"]},
                }
                for t in request["tools"]
            ]
        return body

    def chat(self, request, cancel, on_text):
        headers = {"authorization": f"Bearer {self.api_key}"} if self.api_key else {}
        chunks = _send(self.transport, f"{self.base_url}/chat/completions", headers, self._body(request))
        return _read(chunks, cancel, _OpenAIStream(on_text))


class _OpenAIStream:
    """The state of one OpenAI answer, built from its server-sent events."""

    def __init__(self, on_text):
        self.on_text = on_text
        self.text, self.calls, self.usage, self.stop = "", {}, _usage(), None
        self.ended = False

    def feed(self, event):
        self.ended = self.ended or event is DONE
        if event.get("error"):
            raise ProviderError(event["error"].get("message", "The provider sent an error."))
        for choice in event.get("choices") or []:
            self._choice(choice)
        if event.get("usage"):
            u = event["usage"]
            cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
            self.usage = _usage(u.get("prompt_tokens", 0), u.get("completion_tokens", 0), cached)

    def _choice(self, choice):
        delta = choice.get("delta") or {}
        if delta.get("content"):
            self.text += delta["content"]
            self.on_text(delta["content"])
        for call in delta.get("tool_calls") or []:
            self._tool_call(call)
        self.stop = choice.get("finish_reason") or self.stop
        self.ended = self.ended or self.stop is not None

    def _tool_call(self, call):
        entry = self.calls.setdefault(call["index"], {"id": None, "name": None, "arguments": ""})
        function = call.get("function") or {}
        entry["id"] = call.get("id") or entry["id"]
        entry["name"] = function.get("name") or entry["name"]
        entry["arguments"] += function.get("arguments") or ""

    def result(self):
        for call in self.calls.values():
            _check_not_cut(call["name"], call["arguments"], self.stop)
        parts = [{"type": "text", "text": self.text}] if self.text else []
        parts += [
            {"type": "tool-use", "id": c["id"], "name": c["name"], "arguments": _arguments(c["name"], c["arguments"])}
            for _, c in sorted(self.calls.items())
        ]
        return {"parts": parts, "stopReason": self.stop, "usage": self.usage}


def provider_for(vault, transport=None):
    """A `provider_for(agent, provider_record)` for the Runtime: the provider of the record of
    the agent, with the key from the vault (the `credentialRef` of the record)."""

    def choose(agent, record):
        if record is None:
            raise ProviderError("The agent has no provider.")
        attributes = record["attributes"]
        ref = attributes.get("credentialRef")
        key = vault.resolve(ref) if ref else None
        options = {"api_key": key, "base_url": attributes.get("baseUrl"), "transport": transport}
        if attributes["kind"] == "anthropic":
            return AnthropicProvider(**options)
        if attributes["kind"] in ("openai", "openai-compatible", "ollama"):
            return OpenAIProvider(**options)
        raise ProviderError(f"The server cannot run the provider kind {attributes['kind']}.")

    return choose
