"""The event fixtures of the conformance suite.

parse_event accepts each valid event as it is, and refuses each invalid input at its path
(docs/protocol.md, section 2).
"""

import json
import math
import unittest

from support import FIXTURES, fixture

from foreman_fastapi.events import parse_event


def _event(**fields):
    base = {"v": 1, "session": "s1", "seq": 0, "at": "2026-12-03T10:00:00.000Z"}
    base.update(fields)
    return base


class FixtureTest(unittest.TestCase):
    """One test for each row of the event fixture."""


def _valid(row):
    def test(self):
        result = parse_event(row["event"])
        self.assertTrue(result["ok"], result.get("error"))
        self.assertEqual(row["event"], result["event"])

    return test


def _invalid(row):
    def test(self):
        result = parse_event(row["input"])
        self.assertFalse(result["ok"], row["name"])
        self.assertEqual(row["path"], result["error"]["path"])

    return test


# events-next.json has the rows of wave 7 until they move into events.json (ADR 0100).
for _name in [name for name in ("events", "events-next") if (FIXTURES / f"{name}.json").exists()]:
    for _row in fixture(_name)["valid"]:
        setattr(FixtureTest, "test_accepts_" + _row["name"].replace(" ", "_"), _valid(_row))
    for _row in fixture(_name)["invalid"]:
        setattr(FixtureTest, "test_refuses_" + _row["name"].replace(" ", "_"), _invalid(_row))


class EventsTest(unittest.TestCase):
    def test_accepts_json_text(self):
        text = json.dumps(_event(type="error", code="x", message="y"))
        self.assertEqual("error", parse_event(text)["event"]["type"])

    def test_keeps_only_the_fields_of_the_protocol(self):
        result = parse_event(_event(type="error", code="x", message="y", extra=1))
        self.assertNotIn("extra", result["event"])

    def test_checks_the_side_that_sent_the_event(self):
        delta = _event(type="token.delta", turn="t", message="m", text="x")
        result = _event(type="tool.result", toolCall="c1", ok=True, result=None)
        self.assertEqual("type", parse_event(delta, sender="client")["error"]["path"])
        self.assertEqual("type", parse_event(result, sender="server")["error"]["path"])
        self.assertTrue(parse_event(result, sender="client")["ok"])

    def test_a_tool_result_with_ok_needs_a_result(self):
        result = parse_event(_event(type="tool.result", toolCall="c1", ok=True))
        self.assertEqual("result", result["error"]["path"])

    def test_true_is_not_1(self):
        self.assertEqual("v", parse_event(_event(type="error", code="x", message="y", v=True))["error"]["path"])
        self.assertEqual("seq", parse_event(_event(type="error", code="x", message="y", seq=False))["error"]["path"])

    def test_refuses_an_event_that_is_too_large(self):
        big = _event(type="token.delta", turn="t", message="m", text="x" * 2000)
        result = parse_event(json.dumps(big), limits={"max_event_bytes": 1000})
        self.assertEqual("too-large", result["error"]["code"])
        self.assertEqual("too-large", parse_event(big, limits={"max_event_bytes": 1000})["error"]["code"])

    def test_refuses_json_that_is_nested_too_deep(self):
        deep = "x"
        for _ in range(40):
            deep = [deep]
        result = parse_event(_event(type="tool.result", toolCall="c1", ok=True, result=deep))
        self.assertEqual("invalid-event", result["error"]["code"])
        self.assertRegex(result["error"]["path"], r"^result(\[0\])+$")

    def test_refuses_a_name_that_is_too_long(self):
        self.assertEqual("code", parse_event(_event(type="error", code="c" * 257, message="y"))["error"]["path"])

    def test_refuses_a_value_that_is_not_json_data(self):
        result = parse_event(_event(type="tool.result", toolCall="c1", ok=True, result=math.nan))
        self.assertEqual("result", result["error"]["path"])

    def test_refuses_a_wrong_count_of_arguments(self):
        result = parse_event(_event(type="machine", machine="tool-call", id="c", event="deny", args=["a", "b"]))
        self.assertEqual("args", result["error"]["path"])
        self.assertIn("deny takes 0 to 1 arguments, not 2", result["error"]["message"])


if __name__ == "__main__":
    unittest.main()
