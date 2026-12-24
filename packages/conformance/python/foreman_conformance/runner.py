"""The Python runner of the cases.

It sends the requests of each case to a server and matches each answer. The same rules as the
TypeScript runner (packages/conformance/src/runner.ts). The foreman-fastapi package runs it
against the FastAPI app in process.
"""

import json
import time

from . import interpolate, match

MEDIA_TYPE = "application/vnd.api+json"
DEFAULT_TOKENS = {"valid": "conformance", "invalid": "conformance-invalid", "limited": "conformance-limited"}


def _headers(auth, tokens, body, extra):
    headers = {"accept": MEDIA_TYPE, "foreman-version": "1"}
    if auth != "none":
        headers["authorization"] = f"Bearer {tokens[auth]}"
    if body is not None:
        headers["content-type"] = MEDIA_TYPE
    for name, value in extra.items():
        headers[name.lower()] = value
    return headers


# The number of times that the runner sends a poll step, and the pause (in seconds) between two
# tries.
POLL_TRIES = 100
POLL_PAUSE = 0.05


def _build_request(step, captures, tokens):
    request = step["request"]
    body = None
    if "body" in request:
        body = json.dumps(interpolate(request["body"], captures), separators=(",", ":"), ensure_ascii=False)
    headers = _headers(request.get("auth", "valid"), tokens, body, interpolate(request.get("headers", {}), captures))
    return {"method": request["method"], "path": interpolate(request["path"], captures), "headers": headers, "body": body}


def _check_body(expected, text, captures):
    try:
        parsed = json.loads(text)
    except ValueError:
        return False, "body", "is not JSON"
    result = match(expected, parsed, captures)
    if not result["ok"]:
        return False, f"body.{result['path']}" if result["path"] else "body", result["message"]
    return True, result["captures"]


def _check_headers(expected_headers, answer_headers, captures):
    lower = {name.lower(): value for name, value in dict(answer_headers).items()}
    for name, expected in expected_headers.items():
        actual = lower.get(name.lower())
        result = match({name: expected}, {} if actual is None else {name: actual}, captures)
        if not result["ok"]:
            return False, f"headers.{result['path']}", result["message"]
        captures = result["captures"]
    return True, captures


def _run_step(step, call, captures, tokens):
    """Sends the request of one step and matches the answer.

    Gives (True, captures) or (False, path, message).
    """
    expect = step["expect"]
    status, answer_headers, text = call(_build_request(step, captures, tokens))
    if status != expect["status"]:
        return False, "status", f"expected {expect['status']}, got {status}"
    if "body" in expect:
        result = _check_body(expect["body"], text, captures)
        if not result[0]:
            return result
        captures = result[1]
    return _check_headers(expect.get("headers", {}), answer_headers, captures)


def run_case(case, call, tokens=None, sleep=time.sleep):
    """Runs the steps of one case, in order, and stops at the first step that fails.

    It sends a poll step again until it matches, POLL_TRIES times at most. `call` gets
    {"method", "path", "headers", "body"} (body is JSON text or None) and gives
    (status, headers, body text). Gives {"id", "ok": True} or
    {"id", "ok": False, "step", "path", "message"}.
    """
    tokens = {**DEFAULT_TOKENS, **(tokens or {})}
    captures = {}
    for index, step in enumerate(case["steps"]):
        tries = POLL_TRIES if step.get("poll") is True else 1
        result = _run_step(step, call, captures, tokens)
        for _ in range(tries - 1):
            if result[0]:
                break
            sleep(POLL_PAUSE)
            result = _run_step(step, call, captures, tokens)
        if not result[0]:
            return {"id": case["id"], "ok": False, "step": index, "path": result[1], "message": result[2]}
        captures = result[1]
    return {"id": case["id"], "ok": True}


def run_suite(cases, call, tokens=None):
    """Runs each case, one after the other, and counts the results."""
    results = [run_case(case, call, tokens) for case in cases]
    passed = len([result for result in results if result["ok"]])
    return {"results": results, "passed": passed, "failed": len(results) - passed}


def client_call(client):
    """A `call` for a client of the httpx kind, as the TestClient of Starlette and FastAPI."""

    def call(request):
        response = client.request(request["method"], request["path"], content=request["body"], headers=request["headers"])
        return response.status_code, response.headers, response.text

    return call
