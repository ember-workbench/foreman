"""The record store of the resource service on SQLAlchemy.

One row of `foreman_records` for each resource, with its attributes and its relationships as
JSON (ADR 0051). The same interface as MemoryStore, and the same table as the Rails engine.
`foreman_links` has one row for each identifier of a relationship, so a list filters and
pages in SQL (`query`).
"""

import json
import threading

from sqlalchemy import (
    Column,
    DateTime,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    UniqueConstraint,
    delete,
    exists,
    func,
    select,
)

from .memory_store import _ids

metadata = MetaData()

records = Table(
    "foreman_records",
    metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("resource_type", String(64), nullable=False),
    Column("resource_id", String(256), nullable=False),
    Column("payload", Text, nullable=False),
    Column("created_at", DateTime, nullable=False, server_default=func.now()),
    Column("updated_at", DateTime, nullable=False, server_default=func.now(), onupdate=func.now()),
    UniqueConstraint("resource_type", "resource_id", name="index_foreman_records_on_resource_type_and_resource_id"),
)

links = Table(
    "foreman_links",
    metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("resource_type", String(64), nullable=False),
    Column("resource_id", String(256), nullable=False),
    Column("name", String(64), nullable=False),
    Column("target_id", String(256), nullable=False),
    Index("index_foreman_links_on_target", "resource_type", "name", "target_id"),
    Index("index_foreman_links_on_resource", "resource_type", "resource_id"),
)


def _record(row):
    payload = json.loads(row.payload)
    return {
        "type": row.resource_type,
        "id": row.resource_id,
        "attributes": payload["attributes"],
        "relationships": payload["relationships"],
    }


def _filtered(type_, filter):
    """The query of the records of a type with the relationships of `filter`."""
    query = select(records).where(records.c.resource_type == type_)
    for name, id in filter.items():
        link = select(links.c.id).where(
            links.c.resource_type == type_,
            links.c.resource_id == records.c.resource_id,
            links.c.name == name,
            links.c.target_id == id,
        )
        query = query.where(exists(link))
    return query


class SqlStore:
    """`engine` is a SQLAlchemy engine. Call `create_tables()` once, or use a migration that
    makes the same table."""

    def __init__(self, engine):
        self.engine = engine
        # One lock for each store: a StaticPool shares one SQLite connection between threads.
        self._lock = threading.RLock()

    def create_tables(self):
        metadata.create_all(self.engine)

    def list(self, type_):
        query = select(records).where(records.c.resource_type == type_).order_by(records.c.id)
        with self._lock, self.engine.connect() as connection:
            return [_record(row) for row in connection.execute(query)]

    def get(self, type_, id):
        query = select(records).where(records.c.resource_type == type_, records.c.resource_id == id)
        with self._lock, self.engine.connect() as connection:
            row = connection.execute(query).first()
        return None if row is None else _record(row)

    def put(self, record):
        payload = json.dumps({"attributes": record["attributes"], "relationships": record["relationships"]})
        key = (records.c.resource_type == record["type"], records.c.resource_id == record["id"])
        rows = [
            {"resource_type": record["type"], "resource_id": record["id"], "name": name, "target_id": target}
            for name in record["relationships"]
            for target in _ids(record, name)
        ]
        with self._lock, self.engine.begin() as connection:
            changed = connection.execute(records.update().where(*key).values(payload=payload)).rowcount
            if changed == 0:
                connection.execute(
                    records.insert().values(resource_type=record["type"], resource_id=record["id"], payload=payload)
                )
            connection.execute(delete(links).where(links.c.resource_type == record["type"], links.c.resource_id == record["id"]))
            if rows:
                connection.execute(links.insert(), rows)

    def delete(self, type_, id):
        query = delete(records).where(records.c.resource_type == type_, records.c.resource_id == id)
        with self._lock, self.engine.begin() as connection:
            connection.execute(delete(links).where(links.c.resource_type == type_, links.c.resource_id == id))
            return connection.execute(query).rowcount > 0

    def query(self, type_, filter=None, after=None, limit=None):
        """The records of `type_` with the relationships of `filter` ({name: id}), in the order
        of the key, after the record `after`, at most `limit`. Gives (records, the id for the
        next page or None)."""
        query = _filtered(type_, filter or {})
        if after is not None:
            key = select(records.c.id).where(records.c.resource_type == type_, records.c.resource_id == after)
            query = query.where(records.c.id > key.scalar_subquery())
        query = query.order_by(records.c.id)
        if limit is not None:
            query = query.limit(limit + 1)
        with self._lock, self.engine.connect() as connection:
            found = [_record(row) for row in connection.execute(query)]
        if limit is None or len(found) <= limit:
            return found, None
        return found[:limit], found[limit - 1]["id"]
