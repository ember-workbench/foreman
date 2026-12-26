"""parse_event: the trust boundary of the session events (ADR 0009).

The same checks and limits as parseEvent of @foreman-ts/protocol. fixtures/events.json of the
conformance suite checks both.
"""

import json
import math
import re
from datetime import datetime

MAX_NAME_LENGTH = 256
DEFAULT_LIMITS = {"max_event_bytes": 1024 * 1024, "max_name_length": MAX_NAME_LENGTH, "max_depth": 32}
SERVER_TYPES = ["token.delta", "machine", "tool.call", "presence", "notification", "error", "tool.resume"]
CLIENT_TYPES = ["tool.result"]
NOTIFICATION_KINDS = ["run-done", "approval-needed", "error"]
TURN_MODES = ["strict", "round-robin", "moderator", "handoff"]
HUMAN_KINDS = ["approval", "form", "choice"]
ISO_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})\Z")
MAX_SAFE_INTEGER = 2**53 - 1

# The events of each machine, with the type of each argument (ADR 0003, ADR 0013).
MACHINES = {
    "session": {
        "claim": ["name"],
        "release": [],
        "submit": ["names"],
        "handOff": ["name"],
        "acceptHandoff": [],
        "agentDone": [],
        "stop": [],
        "pause": [],
        "resume": [],
        "setMode": [TURN_MODES],
        "close": [],
    },
    "turn": {
        "stream": [],
        "requestTool": ["name"],
        "receiveToolResult": ["name"],
        "requestHuman": [HUMAN_KINDS],
        "answerHuman": [],
        "finish": [],
        "fail": ["text"],
        "cancel": [],
    },
    "tool-call": {
        "requestApproval": [],
        "approve": [],
        "deny": ["name?"],
        "run": [],
        "succeed": [],
        "fail": ["text"],
        "cancel": [],
    },
}


def _no_constant(name):
    raise ValueError(f"{name} is not JSON")


def loads(text):
    """JSON.parse of JavaScript: NaN and Infinity are not JSON."""
    try:
        return json.loads(text, parse_constant=_no_constant)
    except RecursionError as error:
        raise ValueError("The JSON is nested too deep") from error


class _Failure(Exception):
    def __init__(self, code, path, message):
        super().__init__(message)
        self.code = code
        self.path = path
        self.message = message


def _is_name(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_NAME_LENGTH


def _is_names(value):
    return isinstance(value, list) and bool(value) and all(_is_name(item) for item in value)


# The check and the problem text of each argument kind. A kind that is not here is a string.
_ARGUMENT_KINDS = {
    "name": (_is_name, "a name"),
    "name?": (_is_name, "a name"),
    "names": (_is_names, "a list of one or more names"),
}


def _check_argument(kind, value, path):
    if isinstance(kind, list):
        return None if isinstance(value, str) and value in kind else f"{path} must be one of {', '.join(kind)}"
    ok, text = _ARGUMENT_KINDS.get(kind, (lambda item: isinstance(item, str), "a string"))
    return None if ok(value) else f"{path} must be {text}"


def _count_problem(event, kinds, args):
    required = len([kind for kind in kinds if kind != "name?"])
    if required <= len(args) <= len(kinds):
        return None
    count = str(required) if required == len(kinds) else f"{required} to {len(kinds)}"
    return f"{event} takes {count} arguments, not {len(args)}"


def check_machine_event(machine, event, args):
    """Checks the name and the arguments of a machine event. Gives None, or the problem."""
    events = MACHINES[machine]
    if event not in events:
        return f"{machine} has no event {event}"
    kinds = events[event]
    problem = _count_problem(event, kinds, args)
    if problem:
        return problem
    for index, value in enumerate(args):
        problem = _check_argument(kinds[index], value, f"args[{index}]")
        if problem:
            return problem
    return None


def _is_whole(value):
    return isinstance(value, int) and not isinstance(value, bool)


class _Checker:
    def __init__(self, limits):
        self.limits = limits

    def fail(self, path, message, code="invalid-event"):
        raise _Failure(code, path, message)

    def size(self, text):
        if len(text.encode("utf-8")) > self.limits["max_event_bytes"]:
            self.fail("", f"is larger than {self.limits['max_event_bytes']} bytes", "too-large")

    def text(self, text):
        """The value of an event that arrived as JSON text."""
        self.size(text)
        try:
            return loads(text)
        except ValueError:
            return self.fail("", "is not JSON")

    @staticmethod
    def join(path, key):
        if isinstance(key, int):
            return f"{path}[{key}]"
        return f"{path}.{key}" if path else key

    def object(self, value, path):
        if not isinstance(value, dict):
            self.fail(path, "must be an object")
        return value

    def string(self, value, path):
        if not isinstance(value, str):
            self.fail(path, "must be a string")
        return value

    def name(self, value, path):
        if not (isinstance(value, str) and 0 < len(value) <= self.limits["max_name_length"]):
            self.fail(path, "must be a name")
        return value

    def one_of(self, value, choices, path):
        if not (isinstance(value, str) and value in choices):
            self.fail(path, f"must be one of {', '.join(choices)}")
        return value

    def scalar(self, value, path):
        """True for null, a text, a boolean or a number. A number must be finite."""
        if isinstance(value, float) and not math.isfinite(value):
            self.fail(path, "must be JSON data")
        return value is None or isinstance(value, (str, bool, int, float))

    def json(self, value, path, depth):
        """A copy of a JSON value, within the depth limit."""
        if depth > self.limits["max_depth"]:
            self.fail(path, f"is nested deeper than {self.limits['max_depth']} levels")
        if self.scalar(value, path):
            return value
        if isinstance(value, list):
            return [self.json(item, self.join(path, index), depth + 1) for index, item in enumerate(value)]
        if isinstance(value, dict):
            return self.json_object(value, path, depth)
        return self.fail(path, "must be JSON data")

    def json_object(self, value, path, depth):
        source = self.object(value, path)
        copy = {}
        for key, item in source.items():
            if not isinstance(key, str):
                self.fail(path, "must be JSON data")
            copy[key] = self.json(item, self.join(path, key), depth + 1)
        return copy

    @staticmethod
    def time(value):
        if not (isinstance(value, str) and ISO_TIME.match(value)):
            return False
        try:
            datetime.fromisoformat(value.replace("Z", "+00:00")[:19])
        except ValueError:
            return False
        return True

    def kind(self, source, sender):
        """The type of an event. Fails when the version, the type or the sender is wrong."""
        if not (_is_whole(source.get("v")) and source.get("v") == 1):
            self.fail("v", "must be 1")
        kind = source.get("type")
        if kind not in SERVER_TYPES + CLIENT_TYPES:
            self.fail("type", "is not an event type")
        if sender == "client" and kind not in CLIENT_TYPES:
            self.fail("type", f"a client cannot send {kind}")
        if sender == "server" and kind in CLIENT_TYPES:
            self.fail("type", f"the server cannot send {kind}")
        return kind

    def event(self, value, sender):
        source = self.object(value, "")
        kind = self.kind(source, sender)
        session = self.name(source.get("session"), "session")
        seq = source.get("seq")
        if not (_is_whole(seq) and 0 <= seq <= MAX_SAFE_INTEGER):
            self.fail("seq", "must be a whole number, 0 or more")
        if not self.time(source.get("at")):
            self.fail("at", "must be an ISO 8601 time")
        envelope = {"v": 1, "session": session, "seq": seq, "at": source["at"]}
        envelope.update(self.body(kind, source))
        return envelope

    def body(self, kind, source):
        if kind == "token.delta":
            return self.token_delta(source)
        if kind == "machine":
            return self.machine(source)
        if kind.startswith("tool."):
            return self.tool_event(kind, source)
        if kind == "presence":
            return self.presence(source)
        if kind == "notification":
            return self.notification(source)
        return {
            "type": "error",
            "code": self.name(source.get("code"), "code"),
            "message": self.string(source.get("message"), "message"),
        }

    def tool_event(self, kind, source):
        if kind == "tool.call":
            return self.tool_call(source)
        if kind == "tool.result":
            return self.tool_result(source)
        return self.tool_resume(source)

    def token_delta(self, source):
        return {
            "type": "token.delta",
            "turn": self.name(source.get("turn"), "turn"),
            "message": self.name(source.get("message"), "message"),
            "text": self.string(source.get("text"), "text"),
        }

    def tool_call(self, source):
        return {
            "type": "tool.call",
            "toolCall": self.name(source.get("toolCall"), "toolCall"),
            "turn": self.name(source.get("turn"), "turn"),
            "name": self.name(source.get("name"), "name"),
            "arguments": self.json_object(source.get("arguments"), "arguments", 2),
        }

    def machine(self, source):
        machine = self.one_of(source.get("machine"), list(MACHINES), "machine")
        identifier = self.name(source.get("id"), "id")
        event = self.name(source.get("event"), "event")
        raw = source.get("args")
        if not isinstance(raw, list):
            self.fail("args", "must be a list")
        args = [self.json(arg, f"args[{index}]", 2) for index, arg in enumerate(raw)]
        problem = check_machine_event(machine, event, args)
        if problem:
            if problem.startswith(f"{machine} has no event"):
                self.fail("event", problem)
            argument = re.match(r"^(args\[\d+\]) (.*)$", problem)
            if argument:
                self.fail(argument.group(1), argument.group(2))
            self.fail("args", problem)
        return {"type": "machine", "machine": machine, "id": identifier, "event": event, "args": args}

    def tool_result(self, source):
        tool_call = self.name(source.get("toolCall"), "toolCall")
        ok = source.get("ok")
        if ok is True:
            if "result" not in source:
                self.fail("result", "must be JSON data")
            return {
                "type": "tool.result",
                "toolCall": tool_call,
                "ok": True,
                "result": self.json(source["result"], "result", 2),
            }
        if ok is not False:
            self.fail("ok", "must be true or false")
        error = self.object(source.get("error"), "error")
        copy = {"message": self.string(error.get("message"), "error.message")}
        if "code" in error:
            copy["code"] = self.name(error["code"], "error.code")
        return {"type": "tool.result", "toolCall": tool_call, "ok": False, "error": copy}

    def tool_resume(self, source):
        event = {
            "type": "tool.resume",
            "toolCall": self.name(source.get("toolCall"), "toolCall"),
            "turn": self.name(source.get("turn"), "turn"),
            "approval": self.name(source.get("approval"), "approval"),
        }
        if not isinstance(source.get("approved"), bool):
            self.fail("approved", "must be true or false")
        event["approved"] = source["approved"]
        if "reason" in source:
            event["reason"] = self.string(source["reason"], "reason")
        return event

    def presence(self, source):
        members = source.get("members")
        if not isinstance(members, list):
            self.fail("members", "must be a list")
        holder = source.get("holder")
        listed = []
        for index, value in enumerate(members):
            path = f"members[{index}]"
            member = self.object(value, path)
            copy = {
                "id": self.name(member.get("id"), f"{path}.id"),
                "kind": self.one_of(member.get("kind"), ["user", "agent"], f"{path}.kind"),
            }
            if "name" in member:
                copy["name"] = self.string(member["name"], f"{path}.name")
            listed.append(copy)
        return {
            "type": "presence",
            "members": listed,
            "holder": None if holder is None else self.name(holder, "holder"),
        }

    def notification(self, source):
        event = {
            "type": "notification",
            "kind": self.one_of(source.get("kind"), NOTIFICATION_KINDS, "kind"),
            "title": self.string(source.get("title"), "title"),
        }
        if "turn" in source:
            event["turn"] = self.name(source["turn"], "turn")
        if "toolCall" in source:
            event["toolCall"] = self.name(source["toolCall"], "toolCall")
        return event


def parse_event(value, sender=None, limits=None):
    """Checks an event that arrived, as JSON text or as a parsed value.

    Gives {"ok": True, "event": ...} with a new event that has only the fields of the protocol,
    or {"ok": False, "error": {"code", "path", "message"}}. `sender` is "client" or "server".
    """
    checker = _Checker({**DEFAULT_LIMITS, **(limits or {})})
    try:
        if isinstance(value, str):
            event = checker.event(checker.text(value), sender)
        else:
            event = checker.event(value, sender)
            checker.size(json.dumps(event, separators=(",", ":"), ensure_ascii=False))
        return {"ok": True, "event": event}
    except _Failure as failure:
        return {"ok": False, "error": {"code": failure.code, "path": failure.path, "message": failure.message}}
