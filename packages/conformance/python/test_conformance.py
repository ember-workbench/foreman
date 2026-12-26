"""The Python half of the language-neutral suite.

The cases load and pass the structural check, and the Python matcher gives the result of each
row of fixtures/matcher.json. The foreman-fastapi package (M8) runs the cases against the
FastAPI app with this code.
"""

import unittest

import foreman_conformance as fc


class CasesTest(unittest.TestCase):
    def test_each_case_loads_with_no_problem(self):
        cases = fc.all_cases()
        self.assertGreaterEqual(len(cases), 10)
        ids = [c["id"] for c in cases]
        self.assertEqual(sorted(ids), ids)
        for c in cases:
            self.assertEqual([], fc.check_case(c), c["id"])

    def test_the_check_finds_each_problem_of_a_bad_case(self):
        self.assertEqual(
            [
                "id must be a lower-case name",
                "title must be a string",
                "covers must be a list of protocol parts",
                "steps must be a list of one or more steps",
            ],
            fc.check_case({}),
        )
        bad = {
            "id": "x",
            "title": "t",
            "covers": ["magic"],
            "steps": [
                {
                    "request": {"method": "FETCH", "path": "x", "auth": "maybe", "headers": {"a": 1}},
                    "expect": {"status": 99},
                }
            ],
        }
        self.assertEqual(
            [
                "covers[0] must be one of version, auth, errors, rate-limits, resources",
                "steps[0].request.method must be one of GET, POST, PATCH, DELETE",
                "steps[0].request.path must start with /",
                "steps[0].request.auth must be one of valid, none, invalid, limited",
                "steps[0].request.headers.a must be a string",
                "steps[0].expect.status must be an HTTP status",
            ],
            fc.check_case(bad),
        )

    def test_the_event_fixture_has_valid_and_invalid_events_with_paths(self):
        events = fc.fixture("events")
        self.assertGreaterEqual(len(events["valid"]), 8)
        for row in events["valid"]:
            self.assertEqual(1, row["event"]["v"], row["name"])
        for row in events["invalid"]:
            self.assertIsInstance(row["path"], str, row["name"])

    def test_an_id_with_a_line_end_and_null_headers_are_problems(self):
        request = {"method": "GET", "path": "/foreman/tools", "headers": None}
        step = {"request": request, "expect": {"status": 200, "headers": None}}
        case = {"id": "a\n", "title": "t", "covers": ["errors"], "steps": [step]}
        self.assertEqual(
            [
                "id must be a lower-case name",
                "steps[0].request.headers must be an object",
                "steps[0].expect.headers must be an object",
            ],
            fc.check_case(case),
        )

    def test_a_poll_step_must_be_a_boolean(self):
        step = {"poll": True, "request": {"method": "GET", "path": "/v"}, "expect": {"status": 200}}
        good = {"id": "x", "title": "t", "covers": ["version"], "steps": [step]}
        self.assertEqual([], fc.check_case(good))
        bad = {**good, "steps": [{**step, "poll": "yes"}]}
        self.assertEqual(["steps[0].poll must be a boolean"], fc.check_case(bad))

    def test_the_pending_list_names_cases_that_exist_for_each_server(self):
        every = [c["id"] for c in fc.all_cases()]
        pending = fc.pending()
        self.assertEqual(sorted(fc.SERVERS), sorted(pending))
        for server, ids in pending.items():
            for case_id in ids:
                self.assertIn(case_id, every, server)

    def test_cases_for_a_server_leave_out_its_pending_cases(self):
        every = [c["id"] for c in fc.all_cases()]
        pending = fc.pending()
        for server in fc.SERVERS:
            self.assertEqual([i for i in every if i not in pending[server]], [c["id"] for c in fc.cases_for(server)])
        waiting = {i for ids in pending.values() for i in ids}
        self.assertEqual([i for i in every if i not in waiting], [c["id"] for c in fc.cases()])

    def test_interpolate_puts_captures_into_strings(self):
        self.assertEqual("/foreman/sessions/s1", fc.interpolate("/foreman/sessions/${s}", {"s": "s1"}))
        with self.assertRaises(KeyError):
            fc.interpolate("${nope}", {})


class MatcherTest(unittest.TestCase):
    """One test for each row of the matcher fixture."""

    def test_nested_values_of_300_levels(self):
        # The matcher before the health refactor passed 997 levels.
        for wrap in (lambda inner: {"a": inner}, lambda inner: [inner]):
            expected, actual = "$capture:x", "deep"
            for _ in range(300):
                expected, actual = wrap(expected), wrap(actual)
            self.assertEqual({"ok": True, "captures": {"x": "deep"}}, fc.match(expected, actual))

    def test_a_dict_that_holds_itself_ends_with_a_recursion_error(self):
        def cycle():
            value = {}
            value["a"] = value
            return value

        with self.assertRaises(RecursionError):
            fc.match(cycle(), cycle())

    def test_a_none_key_is_a_key(self):
        self.assertEqual({"ok": True, "captures": {}}, fc.match({None: 1}, {None: 1}))
        self.assertEqual(
            {"ok": False, "path": None, "message": "expected 1, got 2"}, fc.match({None: 1}, {None: 2})
        )


def _matcher_test(row):
    def test(self):
        result = fc.match(row["expected"], row["actual"], row.get("captures", {}))
        self.assertEqual(row["match"], result["ok"])
        if not result["ok"]:
            self.assertEqual(row.get("path", ""), result["path"])
        if result["ok"] and "captured" in row:
            self.assertEqual(row["captured"], result["captures"])

    return test


for _row in fc.fixture("matcher")["cases"]:
    setattr(MatcherTest, "test_" + _row["name"].replace(" ", "_"), _matcher_test(_row))


if __name__ == "__main__":
    unittest.main()
