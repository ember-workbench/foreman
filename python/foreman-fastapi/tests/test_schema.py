import json
import unittest

from support import PROTOCOL_JSON

from foreman_fastapi import schema as s
from foreman_fastapi.schema import ResourceError


def _body(type_, attributes=None, **data):
    body = {"type": type_}
    if attributes is not None:
        body["attributes"] = attributes
    body.update(data)
    return {"data": body}


class SchemaTest(unittest.TestCase):
    def refused(self, code, pointer, fn):
        with self.assertRaises(ResourceError) as caught:
            fn()
        self.assertEqual(code, caught.exception.code)
        self.assertEqual(pointer, caught.exception.pointer)
        return caught.exception

    def test_the_copy_of_the_schemas_is_current(self):
        api = json.loads((PROTOCOL_JSON / "openapi.json").read_text())
        livery = json.loads((PROTOCOL_JSON / "livery.schema.json").read_text())
        message = "foreman_fastapi/schemas.json is old. Copy the schemas again (see the README)."
        self.assertEqual(api["components"]["schemas"], s.document()["schemas"], message)
        self.assertEqual(livery, s.document()["livery"], message)

    def test_the_checker_knows_each_keyword_of_the_schemas(self):
        known = {
            "$ref",
            "$schema",
            "$id",
            "$comment",
            "type",
            "const",
            "enum",
            "maxLength",
            "minLength",
            "pattern",
            "format",
            "minimum",
            "minItems",
            "items",
            "required",
            "properties",
            "additionalProperties",
            "allOf",
            "oneOf",
            "readOnly",
            "description",
            "title",
        }
        found = set()

        def walk(value):
            if isinstance(value, dict):
                for key, item in value.items():
                    found.add(key)
                    for child in item.values() if key in ("properties", "$defs") and isinstance(item, dict) else [item]:
                        walk(child)
            elif isinstance(value, list):
                for item in value:
                    walk(item)

        walk(list(s.document()["schemas"].values()))
        walk(s.document()["livery"])
        self.assertEqual(set(), found - known)

    def test_check_write_gives_the_data_of_a_good_body(self):
        data = s.check_write("session", _body("session", {"mode": "strict"}))
        self.assertEqual({"type": "session", "attributes": {"mode": "strict"}}, data)

    def test_check_write_refuses_a_body_with_no_data(self):
        self.refused("bad-request", None, lambda: s.check_write("session", {"nope": 1}))
        self.refused("bad-request", None, lambda: s.check_write("session", []))

    def test_check_write_refuses_another_type(self):
        self.refused("conflict", "/data/type", lambda: s.check_write("session", _body("turn")))

    def test_check_write_refuses_a_value_that_is_not_in_the_enum(self):
        error = self.refused(
            "invalid", "/data/attributes/mode", lambda: s.check_write("session", _body("session", {"mode": "chaos"}))
        )
        self.assertTrue(error.message.startswith("mode "))

    def test_check_write_refuses_a_read_only_or_unknown_attribute(self):
        error = self.refused(
            "invalid", "/data/attributes/state", lambda: s.check_write("session", _body("session", {"state": "closed"}))
        )
        self.assertEqual("state is not writable", error.message)
        self.refused("invalid", "/data/attributes/magic", lambda: s.check_write("tool", _body("tool", {"magic": 1})))

    def test_check_write_refuses_a_read_only_or_unknown_relationship(self):
        self.refused(
            "invalid",
            "/data/relationships/turns",
            lambda: s.check_write("session", _body("session", relationships={"turns": {"data": []}})),
        )
        self.refused(
            "invalid",
            "/data/relationships/owner",
            lambda: s.check_write("session", _body("session", relationships={"owner": {"data": None}})),
        )

    def test_check_write_checks_patterns_lengths_and_formats(self):
        self.refused("invalid", "/data/attributes/name", lambda: s.check_write("tool", _body("tool", {"name": "has space"})))
        self.refused(
            "invalid",
            "/data/attributes/webhookUrl",
            lambda: s.check_write("tool", _body("tool", {"webhookUrl": "not a url"})),
        )
        self.refused("invalid", "/data/attributes/inputSchema", lambda: s.check_write("tool", _body("tool", {"inputSchema": []})))
        s.check_write("tool", _body("tool", {"webhookUrl": "https://example.com/hook", "description": ""}))
        self.refused(
            "invalid", "/data/attributes/title", lambda: s.check_write("session", _body("session", {"title": "x" * 201}))
        )

    def test_a_format_does_not_apply_to_null(self):
        times = {"type": ["string", "null"], "format": "date-time"}
        self.assertIsNone(s.validate(times, None, "/startedAt"))
        self.assertEqual("format", s.validate(times, "today", "/startedAt").keyword)

    def test_a_pattern_matches_the_whole_value_as_in_javascript(self):
        for name in ("echo\n", "echo\nbad name", "bad name\necho"):
            self.refused(
                "invalid", "/data/attributes/name", lambda name=name: s.check_write("tool", _body("tool", {"name": name}))
            )

    def test_check_write_checks_items_and_one_of(self):
        s.check_write("rule", _body("rule", {"triggers": [{"glob": "*.py"}, {"keyword": "deploy"}]}))
        self.refused(
            "invalid",
            "/data/attributes/triggers/1",
            lambda: s.check_write("rule", _body("rule", {"triggers": [{"glob": "*.py"}, {"x": 1}]})),
        )

    def test_check_write_checks_a_relationship_identifier(self):
        self.refused(
            "invalid",
            "/data/relationships/livery/data",
            lambda: s.check_write("session", _body("session", relationships={"livery": {"data": {"type": "tool", "id": "x"}}})),
        )

    def test_check_attributes_needs_each_attribute(self):
        self.refused("invalid", "/data/attributes/name", lambda: s.check_attributes("tool", {"description": ""}))
        attributes = {
            "title": None,
            "mode": "strict",
            "state": "idle",
            "createdAt": "2026-12-03T10:00:00.000Z",
            "updatedAt": "2026-12-03T10:00:00.000Z",
        }
        self.assertEqual(attributes, s.check_attributes("session", attributes))
        self.refused(
            "invalid",
            "/data/attributes/createdAt",
            lambda: s.check_attributes("session", {**attributes, "createdAt": "today"}),
        )

    def test_numbers_and_integers(self):
        s.check_write("budget", _body("budget", {"maxSteps": 3, "maxCostUsd": 1.5}))
        for value in (1.5, -1, True):
            self.refused(
                "invalid",
                "/data/attributes/maxSteps",
                lambda value=value: s.check_write("budget", _body("budget", {"maxSteps": value})),
            )

    def test_livery_problem(self):
        livery = {"name": "Bench", "tokens": {"light": {}, "dark": {}}, "launcher": {"mode": "bubble"}}
        self.assertIsNone(s.livery_problem(livery))
        self.assertEqual("/name must be string", s.livery_problem({**livery, "name": 3}))
        without = {key: value for key, value in livery.items() if key != "launcher"}
        self.assertEqual("/ must have required property 'launcher'", s.livery_problem(without))


if __name__ == "__main__":
    unittest.main()


class ToolArgumentsTest(unittest.TestCase):
    def test_tool_arguments_name_each_kind_of_problem_as_the_node_server(self):
        from foreman_fastapi.schema import tool_arguments_problem

        rules = {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"], "additionalProperties": False}
        tail = ". Correct the arguments and call the tool again."
        self.assertIsNone(tool_arguments_problem("find", rules, {"q": "x"}))
        self.assertEqual(
            'The arguments of the tool find are not valid: the arguments must have the property "q"' + tail,
            tool_arguments_problem("find", rules, {}),
        )
        self.assertEqual(
            'The arguments of the tool find are not valid: the arguments must not have the property "z"' + tail,
            tool_arguments_problem("find", rules, {"q": "x", "z": 1}),
        )
        self.assertIsNone(tool_arguments_problem("find", {"$ref": "#/$defs/missing"}, {}))

    def test_a_type_entry_that_is_a_list_or_an_object_is_no_match(self):
        from foreman_fastapi.schema import tool_arguments_problem

        tail = ". Correct the arguments and call the tool again."
        rules = {"type": [{"a": 1}, "integer"], "minimum": 1}
        self.assertEqual(
            "The arguments of the tool t are not valid: the arguments must be >= 1" + tail,
            tool_arguments_problem("t", rules, 0),
        )
        rules = {"type": [["string"], {"a": 1}, "string"], "enum": [-3]}
        self.assertEqual(
            "The arguments of the tool t are not valid: the arguments must be equal to one of the allowed values" + tail,
            tool_arguments_problem("t", rules, "abcdef"),
        )
        self.assertIsNone(tool_arguments_problem("t", {"type": [{"a": 1}, "integer"]}, 5))
