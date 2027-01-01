"""Milestone M8: each conformance case against the FastAPI app, in process.

The requests go to the FastAPI app through the TestClient, with the SQLAlchemy store on SQLite
in memory. The setup has the three tokens of the server under test
(packages/conformance/README.md). The Python reader and runner of the suite must be on the
path (PYTHONPATH=packages/conformance/python).
"""

import unittest

import foreman_conformance
import scripts
from fastapi.testclient import TestClient
from foreman_conformance.runner import client_call, run_case
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool

from foreman_fastapi import Foreman, RateLimiter
from foreman_fastapi.sql_store import SqlStore

# The cases of pending.json that FastAPI does not pass yet are left out (ADR 0100).
CASES = foreman_conformance.cases_for("fastapi")
PRINCIPALS = {"conformance": {"id": "conformance"}, "conformance-limited": {"id": "conformance-limited"}}
# The limited user has an empty bucket that gets one token each minute.
LIMITED = {"per_user": {"capacity": 0, "refill_per_second": 1 / 60}}
# The token `conformance` has no limit on registry writes in this setup only.
NO_WRITE_LIMIT = {"registry_writes": {"capacity": float("inf"), "refill_per_second": 0}}


def server_under_test(test, keep=None):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    test.addCleanup(engine.dispose)
    store = SqlStore(engine)
    store.create_tables()
    foreman = Foreman(
        authenticate=PRINCIPALS.get,
        store=store,
        rate_limiter=RateLimiter(limits_for=lambda p: LIMITED if p["id"] == "conformance-limited" else NO_WRITE_LIMIT),
        provider_for=scripts.provider_for,
        tools=scripts.TOOLS,
    )
    test.addCleanup(foreman.runtime.shutdown)
    if keep is not None:
        keep.append(foreman)
    return client_call(TestClient(foreman.app()))


class FastApiConformanceTest(unittest.TestCase):
    def test_the_suite_has_each_case(self):
        self.assertGreaterEqual(len(CASES), 13)

    def test_the_cases_pass_one_after_the_other_on_one_server(self):
        servers = []
        call = server_under_test(self, servers)
        failed = []
        for case in CASES:
            result = run_case(case, call)
            failed += [] if result["ok"] else [result]
            # Each case gives its agents and tools their own names, so the cases need no cleanup.
            # The runs of a case end before the next case.
            servers[0].runtime.wait(5)
        self.assertEqual([], failed)


def _case_test(case):
    def test(self):
        self.assertEqual({"id": case["id"], "ok": True}, run_case(case, server_under_test(self)))

    return test


for _case in CASES:
    setattr(FastApiConformanceTest, f"test_{_case['id'].replace('-', '_')}", _case_test(_case))


if __name__ == "__main__":
    unittest.main()
