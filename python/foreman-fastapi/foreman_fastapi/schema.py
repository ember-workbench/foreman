"""The checks of the bodies and the attributes of the resources.

The schemas are a copy of the OpenAPI components and the livery JSON Schema of
@foreman-ts/protocol (schemas.json), so the checks and the document cannot differ. The checker
knows only the keywords that these schemas use. The same rules as the foreman-harness gem.
"""

import json
import re
from functools import lru_cache
from pathlib import Path

from . import protocol

FILE = Path(__file__).with_name("schemas.json")
ISO_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})\Z")
FORMATS = {
    "uri": re.compile(r"^[a-z][a-z0-9+.-]*:[^\s]+\Z", re.IGNORECASE),
    "uri-reference": re.compile(r"^\S*\Z"),
    "date-time": ISO_TIME,
}


class ResourceError(Exception):
    """The error of a resource operation, with a code of the protocol."""

    def __init__(self, code, message, pointer=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.pointer = pointer

    def to_document(self):
        return protocol.error_document(self.code, self.message, {"pointer": self.pointer} if self.pointer else None)


class Problem:
    """The first problem of a check.

    The keyword, the JSON pointer of the wrong field, the message, and the pointer of the value
    that has the problem (as the Ajv instancePath).
    """

    def __init__(self, keyword, pointer, message, instance=None):
        self.keyword = keyword
        self.pointer = pointer
        self.message = message
        self.instance = pointer if instance is None else instance


@lru_cache(maxsize=1)
def document():
    return json.loads(FILE.read_text())


def pascal(type_):
    """`tool-call` becomes `ToolCall`, as in the OpenAPI document."""
    return "".join(word.capitalize() for word in type_.split("-"))


def schema(name):
    return document()["schemas"][name]


@lru_cache(maxsize=None)
def relationships(type_):
    """The relationships of a type: {name: {"type", "many", "read_only"}}."""
    out = {}
    for name, definition in schema(f"{pascal(type_)}Relationships").get("properties", {}).items():
        data = definition["properties"]["data"]
        many = data.get("type") == "array"
        identifier = data["items"] if many else (data["oneOf"][0] if "oneOf" in data else data)
        out[name] = {
            "type": identifier["properties"]["type"]["const"],
            "many": many,
            "read_only": definition.get("readOnly") is True,
        }
    return out


def tool_arguments_problem(name, rules, arguments):
    """Checks the arguments of a tool call against the JSON Schema of the tool (ADR 0110, ADR 0193).

    Gives None, or the error for the model, in the words of the Node server. It names only the
    first problem. A schema that this checker cannot read gives no check.
    """
    if not isinstance(rules, dict):
        return None
    try:
        problem = validate(rules, arguments, "")
    except Exception:  # A schema that this checker cannot read gives no check, as in Node.
        return None
    if problem is None:
        return None
    return f"The arguments of the tool {name} are not valid: {_tool_problem(problem)}. Correct the arguments and call the tool again."


def _tool_problem(problem):
    where = problem.instance or "the arguments"
    prop = problem.pointer.split("/")[-1]
    if problem.keyword == "required":
        return f'{where} must have the property "{prop}"'
    if problem.keyword == "additionalProperties":
        return f'{where} must not have the property "{prop}"'
    return f"{where} {problem.message}"


def _invalid(problem):
    field = problem.pointer.split("/")[-1]
    reason = "is not writable" if problem.keyword == "additionalProperties" else problem.message
    return ResourceError("invalid", f"{field} {reason}".strip(), problem.pointer)


def check_write(type_, body):
    """Checks the body of a create or an update of `type_`, and gives its `data`.

    It refuses an attribute that is not writable (read-only or unknown) and a read-only
    relationship.
    """
    if not (isinstance(body, dict) and isinstance(body.get("data"), dict)):
        raise ResourceError("bad-request", "The body must be a JSON:API document with data.")
    if body["data"].get("type") != type_:
        raise ResourceError("conflict", f"The type must be {type_}.", "/data/type")
    problem = validate(schema(f"{pascal(type_)}Write"), body, "")
    if problem:
        raise _invalid(problem)
    _check_relationships(type_, body["data"].get("relationships") or {})
    return body["data"]


def _check_relationships(type_, names):
    definitions = relationships(type_)
    for name in names:
        pointer = f"/data/relationships/{name}"
        if name not in definitions:
            raise ResourceError("invalid", f"{name} is not a relationship", pointer)
        if definitions[name]["read_only"]:
            raise ResourceError("invalid", f"{name} is read-only", pointer)


def check_attributes(type_, attributes):
    """Checks a full set of attributes of `type_`: each attribute is there and valid."""
    problem = validate(schema(f"{pascal(type_)}Attributes"), attributes, "/data/attributes")
    if problem:
        raise _invalid(problem)
    return attributes


def livery_problem(value):
    """Checks a value with the livery JSON Schema. Gives the problem, or None."""
    problem = validate(document()["livery"], value, "")
    if problem is None:
        return None
    return f"{problem.instance or '/'} {problem.message}"


@lru_cache(maxsize=None)
def _pattern(source):
    r"""A JSON Schema pattern (a JavaScript RegExp with no flags) as a Python pattern.

    In JavaScript, ^ and $ are the start and the end of the text. In Python, $ also matches
    before a newline at the end, so the pattern uses \A and \Z.
    """
    if source.startswith("^"):
        source = "\\A" + source[1:]
    if source.endswith("$") and not source.endswith("\\$"):
        source = source[:-1] + "\\Z"
    return re.compile(source)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


_JSON_TYPES = {
    "null": lambda value: value is None,
    "boolean": lambda value: isinstance(value, bool),
    "string": lambda value: isinstance(value, str),
    "integer": lambda value: _is_number(value) and (isinstance(value, int) or value.is_integer()),
    "number": lambda value: _is_number(value),
    "array": lambda value: isinstance(value, list),
    "object": lambda value: isinstance(value, dict),
}


def _json_type(kind, value):
    check = _JSON_TYPES.get(kind) if isinstance(kind, str) else None
    return check is not None and check(value)


def _same(left, right):
    """JSON equality: true is not 1."""
    if _is_number(left) and _is_number(right):
        return left == right
    return type(left) is type(right) and left == right


def _type_problem(type_, value, pointer):
    kinds = type_ if isinstance(type_, list) else [type_]
    if any(_json_type(kind, value) for kind in kinds):
        return None
    return Problem("type", pointer, f"must be {','.join(kinds)}")


def _literal_problem(rules, value, pointer):
    """The first problem of the keywords type, const and enum, or None."""
    if "type" in rules:
        problem = _type_problem(rules["type"], value, pointer)
        if problem:
            return problem
    if "const" in rules and not _same(rules["const"], value):
        return Problem("const", pointer, "must be equal to constant")
    if "enum" in rules and not any(_same(item, value) for item in rules["enum"]):
        return Problem("enum", pointer, "must be equal to one of the allowed values")
    return None


def _kind_problem(rules, value, pointer):
    """The first problem of the keywords of the JSON type of `value`, or None."""
    if isinstance(value, str):
        return _string_problem(rules, value, pointer)
    if _is_number(value):
        return _number_problem(rules, value, pointer)
    if isinstance(value, list):
        return _array_problem(rules, value, pointer)
    if isinstance(value, dict):
        return _object_problem(rules, value, pointer)
    return None


def validate(rules, value, pointer):
    """The first problem of `value` against `rules`, or None.

    The keywords run in the order of Ajv, so the first problem is the same as in the Node
    server.
    """
    if "$ref" in rules:
        problem = validate(schema(rules["$ref"].removeprefix("#/components/schemas/")), value, pointer)
        if problem:
            return problem
    problem = _literal_problem(rules, value, pointer)
    if problem:
        return problem
    return _kind_problem(rules, value, pointer) or _combination_problem(rules, value, pointer)


def _length_problem(rules, value, pointer):
    if "maxLength" in rules and len(value) > rules["maxLength"]:
        return Problem("maxLength", pointer, f"must NOT have more than {rules['maxLength']} characters")
    if "minLength" in rules and len(value) < rules["minLength"]:
        return Problem("minLength", pointer, f"must NOT have fewer than {rules['minLength']} characters")
    return None


def _string_problem(rules, value, pointer):
    problem = _length_problem(rules, value, pointer)
    if problem:
        return problem
    if "pattern" in rules and not _pattern(rules["pattern"]).search(value):
        return Problem("pattern", pointer, f'must match pattern "{rules["pattern"]}"')
    pattern = FORMATS.get(rules.get("format", ""))
    if pattern and not pattern.match(value):
        return Problem("format", pointer, f'must match format "{rules["format"]}"')
    return None


def _number_problem(rules, value, pointer):
    if "minimum" in rules and value < rules["minimum"]:
        return Problem("minimum", pointer, f"must be >= {rules['minimum']}")
    return None


def _array_problem(rules, value, pointer):
    if "minItems" in rules and len(value) < rules["minItems"]:
        return Problem("minItems", pointer, f"must NOT have fewer than {rules['minItems']} items")
    if "items" in rules:
        for index, item in enumerate(value):
            problem = validate(rules["items"], item, f"{pointer}/{index}")
            if problem:
                return problem
    return None


def _names_problem(rules, value, pointer):
    """The first property that is missing or not allowed, or None."""
    for name in rules.get("required", []):
        if name not in value:
            return Problem("required", f"{pointer}/{name}", f"must have required property '{name}'", pointer)
    if rules.get("additionalProperties") is False:
        properties = rules.get("properties", {})
        extra = next((name for name in value if name not in properties), None)
        if extra is not None:
            return Problem("additionalProperties", f"{pointer}/{extra}", "must NOT have additional properties", pointer)
    return None


def _object_problem(rules, value, pointer):
    names = _names_problem(rules, value, pointer)
    if names:
        return names
    for name, definition in rules.get("properties", {}).items():
        if name in value:
            problem = validate(definition, value[name], f"{pointer}/{name}")
            if problem:
                return problem
    return None


def _combination_problem(rules, value, pointer):
    for part in rules.get("allOf", []):
        problem = validate(part, value, pointer)
        if problem:
            return problem
    if "oneOf" in rules:
        passing = len([part for part in rules["oneOf"] if validate(part, value, pointer) is None])
        if passing != 1:
            return Problem("oneOf", pointer, "must match exactly one schema in oneOf")
    return None
