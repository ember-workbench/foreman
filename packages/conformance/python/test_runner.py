"""The Python runner of the cases.

It sends the requests of a case to a server and matches each answer, with the same rules as
the TypeScript runner (packages/conformance/src/runner.ts).
"""

import json
import unittest
from typing import ClassVar

from foreman_conformance.runner import POLL_TRIES, client_call, run_case, run_suite

CASE = {
    "id": "two-steps",
    "title": "t",
    "covers": ["resources"],
    "steps": [
        {
            "request": {"method": "POST", "path": "/foreman/sessions", "body": {"data": {"type": "session"}}},
            "expect": {
                "status": 201,
                "headers": {"content-type": "$prefix:application/vnd.api+json"},
                "body": {"data": {"id": "$capture:session"}},
            },
        },
        {
            "request": {
                "method": "GET",
                "path": "/foreman/sessions/${session}",
                "auth": "limited",
                "headers": {"Foreman-Version": "2"},
            },
            "expect": {"status": 200, "body": {"data": {"id": "${session}"}}},
        },
    ],
}

JSON_API = {"content-type": "application/vnd.api+json"}

POLLED = {
    "id": "turn-poll",
    "title": "t",
    "covers": ["resources"],
    "steps": [
        {
            "poll": True,
            "request": {"method": "GET", "path": "/foreman/turns/t1"},
            "expect": {"status": 200, "body": {"data": {"attributes": {"state": "done"}}}},
        }
    ],
}


def _turn(state):
    return 200, {}, json.dumps({"data": {"id": "t1", "attributes": {"state": state}}})


def _server(answers):
    """A fake server: it keeps each request and gives the answers in order."""
    requests = []

    def call(request):
        requests.append(request)
        return answers.pop(0)

    return call, requests


class RunnerTest(unittest.TestCase):
    def test_a_case_passes_and_the_runner_sends_the_headers_and_the_captures(self):
        call, requests = _server([(201, JSON_API, '{"data":{"id":"s1"}}'), (200, {}, '{"data":{"id":"s1"}}')])
        self.assertEqual({"id": "two-steps", "ok": True}, run_case(CASE, call))
        first, second = requests
        self.assertEqual("POST", first["method"])
        self.assertEqual(
            {
                "accept": "application/vnd.api+json",
                "foreman-version": "1",
                "authorization": "Bearer conformance",
                "content-type": "application/vnd.api+json",
            },
            first["headers"],
        )
        self.assertEqual('{"data":{"type":"session"}}', first["body"])
        self.assertEqual("/foreman/sessions/s1", second["path"])
        self.assertIsNone(second["body"])
        self.assertEqual("Bearer conformance-limited", second["headers"]["authorization"])
        self.assertEqual("2", second["headers"]["foreman-version"])
        self.assertNotIn("content-type", second["headers"])

    def test_no_token_for_auth_none(self):
        call, requests = _server([(200, {}, "{}")])
        case = {"id": "x", "steps": [{"request": {"method": "GET", "path": "/v", "auth": "none"}, "expect": {"status": 200}}]}
        run_case(case, call)
        self.assertNotIn("authorization", requests[0]["headers"])

    def test_a_wrong_status_fails_at_its_step(self):
        call, _ = _server([(500, {}, "")])
        expected = {"id": "two-steps", "ok": False, "step": 0, "path": "status", "message": "expected 201, got 500"}
        self.assertEqual(expected, run_case(CASE, call))

    def test_a_body_that_is_not_json_fails(self):
        call, _ = _server([(201, {}, "oops")])
        expected = {"id": "two-steps", "ok": False, "step": 0, "path": "body", "message": "is not JSON"}
        self.assertEqual(expected, run_case(CASE, call))

    def test_a_wrong_body_and_a_wrong_header_fail_with_the_path(self):
        call, _ = _server([(201, JSON_API, '{"data":{}}')])
        result = run_case(CASE, call)
        self.assertEqual(("body.data.id", "is missing"), (result["path"], result["message"]))
        call, _ = _server([(201, {"Content-Type": "text/html"}, '{"data":{"id":"s1"}}')])
        self.assertEqual("headers.content-type", run_case(CASE, call)["path"])
        call, _ = _server([(201, {}, '{"data":{"id":"s1"}}')])
        result = run_case(CASE, call)
        self.assertEqual(("headers.content-type", "is missing"), (result["path"], result["message"]))

    def test_a_poll_step_is_sent_again_with_a_pause_until_it_matches(self):
        call, requests = _server([_turn("pending"), (404, {}, ""), _turn("done")])
        pauses = []
        self.assertEqual({"id": "turn-poll", "ok": True}, run_case(POLLED, call, sleep=pauses.append))
        self.assertEqual(3, len(requests))
        self.assertEqual([0.05, 0.05], pauses)

    def test_a_poll_step_reports_its_last_failure_after_the_last_try(self):
        call, requests = _server([_turn("pending") for _ in range(POLL_TRIES)])
        expected = {
            "id": "turn-poll",
            "ok": False,
            "step": 0,
            "path": "body.data.attributes.state",
            "message": 'expected "done", got "pending"',
        }
        self.assertEqual(expected, run_case(POLLED, call, sleep=lambda _: None))
        self.assertEqual(POLL_TRIES, len(requests))

    def test_run_suite_counts_the_results(self):
        call, _ = _server([(201, JSON_API, '{"data":{"id":"s1"}}'), (200, {}, '{"data":{"id":"s1"}}'), (500, {}, "")])
        report = run_suite([CASE, CASE], call)
        self.assertEqual((1, 1), (report["passed"], report["failed"]))
        self.assertEqual([True, False], [r["ok"] for r in report["results"]])

    def test_client_call_uses_a_client_of_the_httpx_kind(self):
        class Answer:
            status_code = 204
            headers: ClassVar = {"x": "1"}
            text = ""

        class Client:
            def __init__(self):
                self.sent = []

            def request(self, method, url, content=None, headers=None):
                self.sent.append((method, url, content, headers))
                return Answer()

        client = Client()
        call = client_call(client)
        self.assertEqual((204, {"x": "1"}, ""), call({"method": "GET", "path": "/p", "headers": {"a": "b"}, "body": None}))
        self.assertEqual([("GET", "/p", None, {"a": "b"})], client.sent)


if __name__ == "__main__":
    unittest.main()
