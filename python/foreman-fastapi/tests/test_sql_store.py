import unittest

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.pool import StaticPool

from foreman_fastapi import Foreman, MemoryStore, Resources
from foreman_fastapi.sql_store import SqlStore, links, records


def _engine():
    # One connection, so each thread of the app sees the same database in memory.
    return create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)


def _record(id, name, type_="tool"):
    return {
        "type": type_,
        "id": id,
        "attributes": {"name": name, "inputSchema": {"type": "object"}},
        "relationships": {"x": {"data": None}},
    }


class SqlStoreTest(unittest.TestCase):
    def setUp(self):
        self.engine = _engine()
        self.addCleanup(self.engine.dispose)
        self.store = SqlStore(self.engine)
        self.store.create_tables()

    def count(self):
        with self.engine.connect() as connection:
            return connection.execute(select(func.count()).select_from(records)).scalar_one()

    def test_the_store_keeps_the_records_in_the_table(self):
        self.store.put(_record("t1", "a"))
        self.store.put(_record("t2", "b"))
        self.assertEqual(2, self.count())
        self.assertEqual(_record("t1", "a"), self.store.get("tool", "t1"))
        self.assertEqual(["t1", "t2"], [r["id"] for r in self.store.list("tool")])
        self.assertIsNone(self.store.get("rule", "t1"))

    def test_put_changes_a_record_that_exists(self):
        self.store.put(_record("t1", "a"))
        self.store.put(_record("t1", "b"))
        self.assertEqual(1, self.count())
        self.assertEqual("b", self.store.get("tool", "t1")["attributes"]["name"])

    def test_delete(self):
        self.store.put(_record("t1", "a"))
        self.assertTrue(self.store.delete("tool", "t1"))
        self.assertFalse(self.store.delete("tool", "t1"))
        self.assertEqual([], self.store.list("tool"))

    def test_the_same_id_can_be_in_two_types(self):
        self.store.put(_record("x", "a"))
        self.store.put(_record("x", "b", "rule"))
        self.assertEqual(2, self.count())

    def test_the_api_on_the_store(self):
        foreman = Foreman(authenticate=lambda token: {"id": "u1"}, store=self.store)
        client = TestClient(foreman.app())
        headers = {"authorization": "Bearer x", "content-type": "application/vnd.api+json"}
        body = '{"data":{"type":"session","attributes":{"mode":"strict","title":"Plan"}}}'
        created = client.post("/foreman/sessions", content=body, headers=headers).json()["data"]
        self.assertEqual("Plan", self.store.get("session", created["id"])["attributes"]["title"])
        self.assertEqual(
            "idle", client.get(f"/foreman/sessions/{created['id']}", headers=headers).json()["data"]["attributes"]["state"]
        )


def _turn(id, session):
    return {
        "type": "turn",
        "id": id,
        "attributes": {},
        "relationships": {"session": {"data": {"type": "session", "id": session}}},
    }


class QueryContract:
    """The same filters and pages for each store."""

    def test_query_filters_by_relationship_in_order(self):
        for id, session in (("t1", "s1"), ("t2", "s2"), ("t3", "s1"), ("t4", "s1")):
            self.store.put(_turn(id, session))
        self.assertEqual((["t1", "t3", "t4"], None), self.ids(self.store.query("turn", {"session": "s1"})))
        self.assertEqual(([], None), self.ids(self.store.query("turn", {"session": "nope"})))
        self.assertEqual((["t1", "t3"], "t3"), self.ids(self.store.query("turn", {"session": "s1"}, limit=2)))
        self.assertEqual((["t4"], None), self.ids(self.store.query("turn", {"session": "s1"}, after="t3", limit=2)))
        self.assertEqual((["t2", "t3"], "t3"), self.ids(self.store.query("turn", {}, after="t1", limit=2)))

    def test_a_change_of_a_relationship_moves_the_record(self):
        self.store.put(_turn("t1", "s1"))
        self.store.put(_turn("t1", "s2"))
        self.assertEqual(["t1"], self.ids(self.store.query("turn", {"session": "s2"}))[0])
        self.assertEqual([], self.ids(self.store.query("turn", {"session": "s1"}))[0])
        self.store.delete("turn", "t1")
        self.assertEqual([], self.ids(self.store.query("turn", {"session": "s2"}))[0])

    def test_a_relationship_to_many(self):
        agents = {"data": [{"type": "agent", "id": "a1"}, {"type": "agent", "id": "a2"}]}
        self.store.put({"type": "turn", "id": "t1", "attributes": {}, "relationships": {"agents": agents}})
        self.assertEqual(["t1"], self.ids(self.store.query("turn", {"agents": "a2"}))[0])

    @staticmethod
    def ids(result):
        records, next_cursor = result
        return [record["id"] for record in records], next_cursor


class SqlQueryTest(QueryContract, unittest.TestCase):
    def setUp(self):
        self.engine = _engine()
        self.addCleanup(self.engine.dispose)
        self.store = SqlStore(self.engine)
        self.store.create_tables()

    def test_the_links_table_has_one_row_for_each_identifier(self):
        self.store.put(_turn("t1", "s1"))
        with self.engine.connect() as connection:
            self.assertEqual(1, connection.execute(select(func.count()).select_from(links)).scalar_one())


class MemoryQueryTest(QueryContract, unittest.TestCase):
    def setUp(self):
        self.store = MemoryStore()


class PageApiTest(unittest.TestCase):
    def test_a_list_with_a_page_has_a_next_link(self):
        foreman = Foreman(authenticate=lambda token: {"id": "u1"}, resources=Resources(ids=iter(["a", "b", "c"]).__next__))
        client = TestClient(foreman.app())
        headers = {"authorization": "Bearer x", "content-type": "application/vnd.api+json"}
        for _ in range(3):
            client.post(
                "/foreman/sessions", content='{"data":{"type":"session","attributes":{"mode":"strict"}}}', headers=headers
            )
        page = client.get("/foreman/sessions?page[size]=2", headers=headers).json()
        self.assertEqual(
            (["a", "b"], "/foreman/sessions?page%5Bsize%5D=2&page%5Bafter%5D=b"),
            ([r["id"] for r in page["data"]], page["links"]["next"]),
        )
        rest = client.get(page["links"]["next"], headers=headers).json()
        self.assertEqual((["c"], None), ([r["id"] for r in rest["data"]], rest.get("links", {}).get("next")))
        self.assertEqual(3, len(client.get("/foreman/sessions", headers=headers).json()["data"]))
        self.assertEqual(400, client.get("/foreman/sessions?page[size]=0", headers=headers).status_code)


if __name__ == "__main__":
    unittest.main()
