import unittest
from datetime import UTC, datetime

from foreman_fastapi.memory_store import MemoryStore
from foreman_fastapi.resources import TYPES, Resources, path, plural, registry_kind, type_of_plural
from foreman_fastapi.schema import ResourceError

NOW = datetime(2026, 12, 4, 10, 0, 0, tzinfo=UTC)


def _body(type_, attributes=None, relationships=None, id=None):
    data = {"type": type_, "attributes": attributes or {}}
    if relationships is not None:
        data["relationships"] = relationships
    if id is not None:
        data["id"] = id
    return {"data": data}


def _ref(type_, id):
    return {"data": {"type": type_, "id": id}}


class ResourcesTest(unittest.TestCase):
    def setUp(self):
        self.count = 0
        self.changes = []

        def ids():
            self.count += 1
            return f"id-{self.count}"

        self.resources = Resources(store=MemoryStore(), clock=lambda: NOW, ids=ids)
        self.resources.on_change(self.changes.append)

    def refused(self, code, pointer, fn):
        with self.assertRaises(ResourceError) as caught:
            fn()
        self.assertEqual(code, caught.exception.code)
        if pointer is not None:
            self.assertEqual(pointer, caught.exception.pointer)
        return caught.exception

    def test_the_types_and_their_plurals(self):
        self.assertEqual(15, len(TYPES))
        self.assertEqual("attachments", plural("attachment"))
        self.assertEqual("mcp-servers", plural("mcp-server"))
        self.assertEqual("tool-call", type_of_plural("tool-calls"))
        self.assertIsNone(type_of_plural("nope"))
        self.assertTrue(registry_kind("livery"))
        self.assertFalse(registry_kind("session"))
        self.assertEqual("/foreman/tool-calls/a%20b", path("tool-call", "a b"))

    def test_create_sets_the_defaults_and_the_read_only_attributes(self):
        session = self.resources.create("session", _body("session", {"mode": "strict"}))
        self.assertEqual(
            {
                "type": "session",
                "id": "id-1",
                "attributes": {
                    "title": None,
                    "mode": "strict",
                    "state": "idle",
                    "createdAt": "2026-12-04T10:00:00.000Z",
                    "updatedAt": "2026-12-04T10:00:00.000Z",
                    "skills": {"enabled": [], "disabled": []},
                    "usage": {"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0},
                    "costUsd": 0,
                },
                "relationships": {},
            },
            session,
        )
        self.assertEqual(session, self.resources.find("session", "id-1"))
        self.assertEqual([("create", "session", "id-1")], [(c["op"], c["type"], c["id"]) for c in self.changes])
        self.assertEqual(session, self.changes[-1]["record"])

    def test_a_new_turn_has_no_times_and_no_mode(self):
        session = self.resources.create("session", _body("session", {"mode": "strict"}))
        turn = self.resources.create(
            "turn",
            _body(
                "turn",
                {"author": "user", "authorId": "u1"},
                relationships={"session": {"data": {"type": "session", "id": session["id"]}}},
            ),
        )
        self.assertEqual((None, None, None), tuple(turn["attributes"][k] for k in ("startedAt", "endedAt", "mode")))

    def test_create_needs_each_required_attribute(self):
        self.refused("invalid", "/data/attributes/mode", lambda: self.resources.create("session", _body("session")))

    def test_create_refuses_an_id_that_exists(self):
        self.resources.create("tool", _body("tool", {"name": "a"}, id="t1"))
        self.refused("conflict", "/data/id", lambda: self.resources.create("tool", _body("tool", {"name": "b"}, id="t1")))

    def test_update_merges_and_counts_the_version_of_a_skill(self):
        self.resources.create("skill", _body("skill", {"name": "deploy", "description": "Deploys."}))
        skill = self.resources.update("skill", "id-1", _body("skill", {"pinned": True}))
        self.assertEqual(2, skill["attributes"]["version"])
        self.assertTrue(skill["attributes"]["pinned"])
        self.refused("conflict", "/data/id", lambda: self.resources.update("skill", "id-1", _body("skill", id="other")))
        self.refused("not-found", None, lambda: self.resources.update("skill", "nope", _body("skill")))

    def test_a_relationship_must_name_a_resource_that_exists(self):
        session = self.resources.create("session", _body("session", {"mode": "strict"}))
        user = {"author": "user", "authorId": "u1"}
        self.refused(
            "invalid",
            "/data/relationships/session",
            lambda: self.resources.create("turn", _body("turn", user, {"session": _ref("session", "nope")})),
        )
        turn = self.resources.create("turn", _body("turn", user, {"session": _ref("session", session["id"])}))
        self.assertEqual([turn["id"]], [t["id"] for t in self.resources.list("turn", {"session": session["id"]})])
        self.assertEqual([], self.resources.list("turn", {"session": "other"}))

    def test_the_registry_rules(self):
        self.resources.create("tool", _body("tool", {"name": "echo"}))
        cases = [
            ("conflict", "name", "tool", {"name": "echo"}),
            ("invalid", "webhookUrl", "tool", {"name": "hook", "execution": "webhook"}),
            ("invalid", "credentialRef", "provider", {"name": "p", "kind": "openai", "credentialRef": "sk-123"}),
            ("invalid", "command", "mcp-server", {"name": "m", "transport": "stdio"}),
            ("invalid", "url", "mcp-server", {"name": "m", "transport": "streamable-http"}),
            ("invalid", "document", "livery", {"name": "l", "document": {}}),
        ]
        for code, field, type_, attributes in cases:
            error = self.refused(
                code,
                f"/data/attributes/{field}",
                lambda type_=type_, attributes=attributes: self.resources.create(type_, _body(type_, attributes)),
            )
        self.assertIn("The livery is not valid", error.message)

    def test_delete(self):
        self.resources.create("rule", _body("rule", {"name": "r"}))
        self.assertTrue(self.resources.delete("rule", "id-1"))
        self.assertFalse(self.resources.delete("rule", "id-1"))
        self.assertIsNone(self.resources.get("rule", "id-1"))
        self.assertEqual(("delete", "rule", "id-1"), tuple(self.changes[-1][k] for k in ("op", "type", "id")))
        self.assertEqual("r", self.changes[-1]["record"]["attributes"]["name"])

    def test_patch_sets_read_only_attributes_for_the_server(self):
        self.resources.create("session", _body("session", {"mode": "strict"}))
        self.assertEqual("closed", self.resources.patch("session", "id-1", {"state": "closed"})["attributes"]["state"])
        self.refused("invalid", "/data/attributes/state", lambda: self.resources.patch("session", "id-1", {"state": "lost"}))

    def test_insert_takes_trusted_data(self):
        call = self.resources.insert("tool-call", {"attributes": {"name": "echo", "state": "running"}})
        self.assertEqual("running", call["attributes"]["state"])
        self.assertIsNone(call["attributes"]["result"])


class MemoryStoreTest(unittest.TestCase):
    def test_the_store_keeps_copies(self):
        store = MemoryStore()
        record = {"type": "tool", "id": "t1", "attributes": {"name": "a"}, "relationships": {}}
        store.put(record)
        record["attributes"]["name"] = "changed"
        self.assertEqual("a", store.get("tool", "t1")["attributes"]["name"])
        store.get("tool", "t1")["attributes"]["name"] = "changed"
        self.assertEqual(["a"], [r["attributes"]["name"] for r in store.list("tool")])
        self.assertIsNone(store.get("rule", "t1"))
        self.assertTrue(store.delete("tool", "t1"))
        self.assertFalse(store.delete("tool", "t1"))
        self.assertEqual([], store.list("tool"))


if __name__ == "__main__":
    unittest.main()
