"""The Python reader of the Foreman conformance suite.

It has the cases, the structural check of a case, the fixtures, and the matcher. The rules are
the same as in the TypeScript runner (packages/conformance/src); fixtures/matcher.json checks
both.
"""

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PARTS = ["version", "auth", "errors", "rate-limits", "resources"]
METHODS = ["GET", "POST", "PATCH", "DELETE"]
AUTHS = ["valid", "none", "invalid", "limited"]
# The servers of the gate. Each one has a list of cases that it does not pass yet (ADR 0100).
SERVERS = ["node", "rails", "fastapi"]
ID = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
ISO_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")
CAPTURE = re.compile(r"\$\{([\w-]+)\}")


class Mismatch(Exception):
    """A difference between the expectation and the answer."""

    def __init__(self, path, message):
        super().__init__(message)
        self.path = path
        self.message = message


def all_cases(directory=None):
    """Each case of cases/, sorted by id."""
    folder = Path(directory) if directory else ROOT / "cases"
    loaded = [json.loads(file.read_text()) for file in folder.glob("*.json")]
    return sorted(loaded, key=lambda c: c["id"])


def pending():
    """The ids of the cases that each server does not pass yet (pending.json, ADR 0100)."""
    value = json.loads((ROOT / "pending.json").read_text())
    return {server: value.get(server, []) for server in SERVERS}


def cases_for(server, directory=None):
    """The cases that `server` passes: each case that is not in its pending list."""
    waiting = pending()[server]
    return [c for c in all_cases(directory) if c["id"] not in waiting]


def cases(directory=None):
    """The cases that no server has in its pending list."""
    waiting = {case_id for ids in pending().values() for case_id in ids}
    return [c for c in all_cases(directory) if c["id"] not in waiting]


def fixture(name):
    """A fixture of fixtures/: "events" or "matcher"."""
    return json.loads((ROOT / "fixtures" / f"{name}.json").read_text())


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _check_strings(value, path, problems):
    if value is None:
        return
    if not isinstance(value, dict):
        problems.append(f"{path} must be an object")
        return
    for key, item in value.items():
        if not isinstance(item, str):
            problems.append(f"{path}.{key} must be a string")


def _check_request(request, path, problems):
    if not isinstance(request, dict):
        problems.append(f"{path}.request must be an object")
        return
    if request.get("method") not in METHODS:
        problems.append(f"{path}.request.method must be one of {', '.join(METHODS)}")
    if not (isinstance(request.get("path"), str) and request["path"].startswith("/")):
        problems.append(f"{path}.request.path must start with /")
    if "auth" in request and request["auth"] not in AUTHS:
        problems.append(f"{path}.request.auth must be one of {', '.join(AUTHS)}")
    _check_strings(request.get("headers"), f"{path}.request.headers", problems)


def _is_http_status(status):
    return isinstance(status, int) and not isinstance(status, bool) and 100 <= status <= 599


def _check_expect(expect, path, problems):
    if not isinstance(expect, dict):
        problems.append(f"{path}.expect must be an object")
        return
    if not _is_http_status(expect.get("status")):
        problems.append(f"{path}.expect.status must be an HTTP status")
    _check_strings(expect.get("headers"), f"{path}.expect.headers", problems)


def _check_step(step, path, problems):
    if not isinstance(step, dict):
        problems.append(f"{path} must be an object")
        return
    _check_request(step.get("request"), path, problems)
    if "poll" in step and not isinstance(step["poll"], bool):
        problems.append(f"{path}.poll must be a boolean")
    _check_expect(step.get("expect"), path, problems)


def _check_covers(covers, problems):
    if not (isinstance(covers, list) and covers):
        problems.append("covers must be a list of protocol parts")
        return
    for index, part in enumerate(covers):
        if part not in PARTS:
            problems.append(f"covers[{index}] must be one of {', '.join(PARTS)}")


def _check_steps(steps, problems):
    if not (isinstance(steps, list) and steps):
        problems.append("steps must be a list of one or more steps")
        return
    for index, step in enumerate(steps):
        _check_step(step, f"steps[{index}]", problems)


def check_case(value):
    """The problems of a case, as text. An empty list for a good case."""
    if not isinstance(value, dict):
        return ["the case must be an object"]
    problems = []
    if not (isinstance(value.get("id"), str) and ID.match(value["id"])):
        problems.append("id must be a lower-case name")
    if not isinstance(value.get("title"), str):
        problems.append("title must be a string")
    _check_covers(value.get("covers"), problems)
    _check_steps(value.get("steps"), problems)
    return problems


def interpolate(value, captures):
    """Puts the captured values into each ${name} of a string, or of the strings of a value."""
    if isinstance(value, str):
        return CAPTURE.sub(lambda m: str(captures[m.group(1)]), value)
    if isinstance(value, list):
        return [interpolate(item, captures) for item in value]
    if isinstance(value, dict):
        return {key: interpolate(item, captures) for key, item in value.items()}
    return value


def _join(path, key):
    if isinstance(key, int):
        return f"{path}[{key}]"
    return f"{path}.{key}" if path else key


def _show(value):
    return json.dumps(value, separators=(",", ":"))


# What a simple placeholder accepts, and how the message names it.
_SIMPLE_PLACEHOLDERS = {
    "$any": (lambda actual: True, "anything"),
    "$string": (lambda actual: isinstance(actual, str), "a string"),
    "$number": (_is_number, "a number"),
    "$digits": (lambda actual: isinstance(actual, str) and re.fullmatch(r"\d+", actual) is not None, "digits"),
    "$time": (lambda actual: isinstance(actual, str) and ISO_TIME.match(actual) is not None, "an ISO 8601 time"),
}


def _fail(path, what, actual):
    raise Mismatch(path, f"expected {what}, got {_show(actual)}")


def _placeholder(expected, actual, path, captures):
    if expected in _SIMPLE_PLACEHOLDERS:
        accepts, what = _SIMPLE_PLACEHOLDERS[expected]
        if not accepts(actual):
            _fail(path, what, actual)
    elif expected.startswith("$prefix:"):
        prefix = expected[len("$prefix:") :]
        if not (isinstance(actual, str) and actual.startswith(prefix)):
            _fail(path, f"a value that starts with {_show(prefix)}", actual)
    elif expected.startswith("$capture:"):
        if not (isinstance(actual, str) or _is_number(actual)):
            _fail(path, "a value to capture", actual)
        captures[expected[len("$capture:") :]] = actual
    else:
        raise Mismatch(path, f"unknown placeholder {expected}")


def _check_list(expected, actual, path, todo):
    if not isinstance(actual, list):
        raise Mismatch(path, f"expected a list, got {_show(actual)}")
    if len(actual) != len(expected):
        raise Mismatch(path, f"expected {len(expected)} items, got {len(actual)}")
    for index in range(len(expected) - 1, -1, -1):
        todo.append((expected[index], actual[index], _join(path, index), None))


def _check_field(item, actual, path, key, todo):
    present = key in actual
    if item == "$absent":
        if present:
            raise Mismatch(_join(path, key), "must be absent")
        return
    if not present:
        raise Mismatch(_join(path, key), "is missing")
    todo.append((item, actual[key], _join(path, key), None))


def _check_object(expected, actual, path, todo):
    if not isinstance(actual, dict):
        raise Mismatch(path, f"expected an object, got {_show(actual)}")
    for key, item in reversed(list(expected.items())):
        todo.append((item, actual, path, key))


def _is_placeholder(text):
    return text.startswith("$") and not text.startswith(("$$", "${"))


def _literal(text, captures):
    return text[1:] if text.startswith("$$") else interpolate(text, captures)


def _visit(step, captures, todo):
    """Checks one value. A list or an object puts the checks of its items on `todo`.

    A step is (expected, actual, path, key). With a key, it is the check of one field of
    the object `actual`, and `path` is the path of that object.
    """
    expected, actual, path, key = step
    if key is not None:
        _check_field(expected, actual, path, key, todo)
        return
    if isinstance(expected, str):
        if _is_placeholder(expected):
            _placeholder(expected, actual, path, captures)
            return
        expected = _literal(expected, captures)
    if isinstance(expected, list):
        _check_list(expected, actual, path, todo)
    elif isinstance(expected, dict):
        _check_object(expected, actual, path, todo)
    else:
        same_kind = type(expected) is type(actual) or (_is_number(expected) and _is_number(actual))
        if not (same_kind and expected == actual):
            raise Mismatch(path, f"expected {_show(expected)}, got {_show(actual)}")


def _check(expected, actual, captures):
    """Checks in the order of a depth-first walk. The walk keeps its own list of checks."""
    todo = [(expected, actual, "", None)]
    while todo:
        _visit(todo.pop(), captures, todo)


def match(expected, actual, captures=None):
    """Matches an answer against an expectation.

    Returns {"ok": True, "captures": ...} or {"ok": False, "path": ..., "message": ...}.
    """
    found = dict(captures or {})
    try:
        _check(expected, actual, found)
    except Mismatch as error:
        return {"ok": False, "path": error.path, "message": error.message}
    return {"ok": True, "captures": found}
