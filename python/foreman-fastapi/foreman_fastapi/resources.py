"""The resource service.

It creates, reads, changes and deletes the JSON:API resources of docs/protocol.md in a record
store, with the checks of the schemas and the rules of the registry (ADR 0008, ADR 0025). The
same rules as Resources and Registry of @foreman-ts/registry.
"""

import copy
import re
import threading
import uuid
from datetime import datetime, timezone
from urllib.parse import quote

from . import schema
from .memory_store import MemoryStore, _page
from .protocol import API_BASE
from .schema import ResourceError

TYPES = {
    "session": "sessions",
    "turn": "turns",
    "message": "messages",
    "tool-call": "tool-calls",
    "tool": "tools",
    "rule": "rules",
    "skill": "skills",
    "agent": "agents",
    "provider": "providers",
    "mcp-server": "mcp-servers",
    "hook": "hooks",
    "livery": "liveries",
    "approval": "approvals",
    "budget": "budgets",
    "attachment": "attachments",
}
REGISTRY_KINDS = ["tool", "rule", "skill", "agent", "provider", "mcp-server", "hook", "livery"]
# A credential reference: a scheme and a name, as vault:anthropic. Never a raw key.
CREDENTIAL_REF = re.compile(r"\A[a-z][a-z0-9-]*:[A-Za-z0-9_./-]{1,200}\Z")
NO_USAGE = {"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0}

# The value of each writable attribute that a create body can leave out.
DEFAULTS = {
    "session": {"title": None, "skills": {"enabled": [], "disabled": []}},
    "turn": {"mode": None},
    "message": {"parts": []},
    "tool-call": {"arguments": {}},
    "tool": {
        "description": "",
        "inputSchema": {"type": "object"},
        "execution": "server",
        "approval": "ask",
        "webhookUrl": None,
    },
    "rule": {"body": "", "triggers": []},
    "skill": {"body": "", "tools": [], "triggers": [], "pinned": False, "enabled": True},
    "agent": {"model": None, "instructions": None, "config": {}},
    "provider": {"baseUrl": None, "credentialRef": None},
    "mcp-server": {"url": None, "command": None, "args": []},
    "hook": {"enabled": True},
    "approval": {"answer": None},
    "budget": {"maxInputTokens": None, "maxOutputTokens": None, "maxCostUsd": None, "maxSteps": None, "timeoutMs": None},
}


def _created(type_, now):
    """The read-only attributes of a new resource. Only the server sets them."""
    return {
        "session": {"state": "idle", "createdAt": now, "updatedAt": now, "usage": dict(NO_USAGE), "costUsd": 0},
        "turn": {
            "state": "pending",
            "humanKind": None,
            "usage": dict(NO_USAGE),
            "costUsd": 0,
            "createdAt": now,
            "startedAt": None,
            "endedAt": None,
        },
        "message": {"createdAt": now},
        "tool-call": {"state": "proposed", "result": None, "error": None, "trimmed": False, "outputHandle": None},
        "skill": {"version": 1},
        "approval": {"state": "pending", "options": None},
        "budget": {"used": {**NO_USAGE, "costUsd": 0, "steps": 0}},
        "attachment": {"size": None, "url": None, "createdAt": now},
    }.get(type_, {})


def _updated(type_, now, before):
    """The read-only attributes that change on each update."""
    if type_ == "session":
        return {"updatedAt": now}
    if type_ == "skill":
        return {"version": before["version"] + 1}
    return {}


def plural(type_):
    return TYPES[type_]


def type_of_plural(name):
    return next((type_ for type_, value in TYPES.items() if value == name), None)


def registry_kind(type_):
    return type_ in REGISTRY_KINDS


def path(type_, id=None):
    """The path of a collection, or of one resource when `id` is given."""
    collection = f"{API_BASE}/{plural(type_)}"
    return collection if id is None else f"{collection}/{quote(id, safe='')}"


def identifiers(value):
    """The identifiers of a relationship value: {"data": ...} with one, many or none."""
    if not isinstance(value, dict):
        return []
    data = value.get("data")
    items = data if isinstance(data, list) else ([] if data is None else [data])
    return [
        item
        for item in items
        if isinstance(item, dict) and isinstance(item.get("type"), str) and isinstance(item.get("id"), str)
    ]


def _keys(value):
    """The (type, id) of each identifier of a relationship value."""
    return [(identifier["type"], identifier["id"]) for identifier in identifiers(value)]


def _iso(moment):
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def _blank(value):
    return value is None or value == ""


def _invalid(field, message):
    return ResourceError("invalid", message, f"/data/attributes/{field}")


def _check_tool(attributes):
    if attributes["execution"] == "webhook" and _blank(attributes["webhookUrl"]):
        raise _invalid("webhookUrl", "A webhook tool needs a webhookUrl.")


def _check_provider(attributes):
    ref = attributes["credentialRef"]
    if ref is not None and not CREDENTIAL_REF.match(ref):
        raise _invalid("credentialRef", "A credentialRef names a secret, as vault:<name>. It is never the secret.")


def _check_mcp_server(attributes):
    if attributes["transport"] == "stdio" and _blank(attributes["command"]):
        raise _invalid("command", "A stdio MCP server needs a command.")
    if attributes["transport"] == "streamable-http" and _blank(attributes["url"]):
        raise _invalid("url", "A Streamable HTTP MCP server needs a url.")


def _check_livery(attributes):
    problem = schema.livery_problem(attributes["document"])
    if problem:
        raise _invalid("document", f"The livery is not valid: {problem}")


_REGISTRY_CHECKS = {
    "tool": _check_tool,
    "provider": _check_provider,
    "mcp-server": _check_mcp_server,
    "livery": _check_livery,
}


class Resources:
    def __init__(self, store=None, clock=None, ids=None):
        self.store = store if store is not None else MemoryStore()
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self._ids = ids or (lambda: str(uuid.uuid4()))
        self._listeners = []
        # Each write reads the store first, so two requests at the same time would lose a change.
        # The lock is for this process only. The listeners run without it.
        self.lock = threading.RLock()

    def now(self):
        """The current time, as ISO 8601 with milliseconds."""
        return _iso(self._clock())

    def on_change(self, listener):
        """Calls `listener` after each change with {"op", "type", "id", "record"}.

        The record of a delete is the record before the delete.
        """
        self._listeners.append(listener)

    def list(self, type_, filter=None):
        """The resources of `type_`. With `filter` ({relationship: id}), only the resources
        with those relationships."""
        return self.page(type_, filter)[0]

    def page(self, type_, filter=None, after=None, limit=None):
        """A page of the resources of `type_`, in order: (records, the id for `after` of the
        next page, or None). The store filters and pages when it has `query` (ADR 0051)."""
        if hasattr(self.store, "query"):
            return self.store.query(type_, filter or {}, after, limit)
        records = [
            record
            for record in self.store.list(type_)
            if all(
                any(identifier["id"] == id for identifier in identifiers(record["relationships"].get(name)))
                for name, id in (filter or {}).items()
            )
        ]
        return _page(records, after, limit)

    def get(self, type_, id):
        return self.store.get(type_, id)

    def find(self, type_, id):
        """The resource, or a `not-found` error."""
        record = self.get(type_, id)
        if record is None:
            raise ResourceError("not-found", f"No {type_} has the id {id}.")
        return record

    def create(self, type_, body):
        """Creates a resource from a JSON:API body (a client request)."""
        data = schema.check_write(type_, body)
        with self.lock:
            if "id" in data and self.store.get(type_, data["id"]) is not None:
                raise ResourceError("conflict", f"A {type_} with the id {data['id']} exists.", "/data/id")
            record = self._insert(type_, data)
        return self._emit("create", record)

    def insert(self, type_, data):
        """Creates a resource from trusted data (the server). It can set the read-only attributes."""
        with self.lock:
            record = self._insert(type_, data)
        return self._emit("create", record)

    def _insert(self, type_, data):
        attributes = {**DEFAULTS.get(type_, {}), **_created(type_, self.now()), **(data.get("attributes") or {})}
        record = {
            "type": type_,
            "id": data.get("id") or self._ids(),
            "attributes": schema.check_attributes(type_, copy.deepcopy(attributes)),
            "relationships": copy.deepcopy(data.get("relationships") or {}),
        }
        return self._keep(record, None)

    def update(self, type_, id, body):
        """Changes a resource from a JSON:API body (a client request)."""
        data = schema.check_write(type_, body)
        if "id" in data and data["id"] != id:
            raise ResourceError("conflict", f"The id must be {id}.", "/data/id")
        return self.patch(type_, id, data.get("attributes") or {}, data.get("relationships"))

    def patch(self, type_, id, attributes, relationships=None):
        """Changes a resource from trusted data (the server). It can set the read-only attributes."""
        with self.lock:
            before = self.find(type_, id)
            merged = {**before["attributes"], **attributes, **_updated(type_, self.now(), before["attributes"])}
            record = {
                "type": type_,
                "id": id,
                "attributes": schema.check_attributes(type_, copy.deepcopy(merged)),
                "relationships": {**before["relationships"], **copy.deepcopy(relationships or {})},
            }
            self._keep(record, before)
        return self._emit("update", record)

    def delete(self, type_, id):
        """Deletes a resource. False when no resource has this id."""
        with self.lock:
            record = self.store.get(type_, id)
            deleted = self.store.delete(type_, id)
        if deleted:
            self._emit("delete", record)
        return deleted

    def _emit(self, op, record):
        change = {"op": op, "type": record["type"], "id": record["id"], "record": record}
        for listener in self._listeners:
            listener(change)
        return record

    def _check_links(self, record, before):
        """Checks that each new identifier of a record exists. An identifier that the record had
        before can name a deleted resource, so a tool call can still end when its tool is gone."""
        for name, value in record["relationships"].items():
            kept = _keys(before["relationships"].get(name)) if before else []
            for type_, id in _keys(value):
                if (type_, id) not in kept and not self._exists(type_, id):
                    raise ResourceError("invalid", f"No {type_} has the id {id}.", f"/data/relationships/{name}")

    def _exists(self, type_, id):
        return type_ in TYPES and self.store.get(type_, id) is not None

    def _keep(self, record, before):
        self._check_links(record, before)
        if registry_kind(record["type"]):
            self._registry_rules(record, before)
        self.store.put(record)
        return record

    def _registry_rules(self, record, before):
        type_, attributes = record["type"], record["attributes"]
        name = attributes.get("name")
        if isinstance(name, str) and (before is None or before["attributes"].get("name") != name):
            if self._name_taken(record, name):
                raise ResourceError("conflict", f"A {type_} with the name {name} exists.", "/data/attributes/name")
        check = _REGISTRY_CHECKS.get(type_)
        if check is not None:
            check(attributes)

    def _name_taken(self, record, name):
        return any(o["id"] != record["id"] and o["attributes"].get("name") == name for o in self.store.list(record["type"]))
