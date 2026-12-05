"""Exercise the fixed-offer staging CLI with disposable SQLite and probe fixtures."""

from contextlib import closing
from copy import deepcopy
from pathlib import Path
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "runtime/compute_lease.py"
EXAMPLES = ROOT / "contracts/examples/compute-lease"
OBSERVATION = EXAMPLES / "observation.json"
POLICY = EXAMPLES / "owner-policy.json"
REQUEST = EXAMPLES / "lease-request.json"
COMPLETION = EXAMPLES / "completion.json"
OBSERVED = 1_796_463_900_000
LEASE = "compute-demo-001"


class ComputeLeaseTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name)
        self.database = self.path / "compute.sqlite3"

    def command(self, now, action, *arguments):
        return [sys.executable, "-B", CLI, "--fixture-now-ms", str(now), action, *arguments]

    def call(self, now, action, *arguments, status=0):
        process = subprocess.run(self.command(now, action, *arguments), check=False, timeout=5,
                                 capture_output=True, text=True)
        self.assertEqual(process.returncode, status, process.stdout or process.stderr)
        self.assertEqual(process.stderr, "")
        return json.loads(process.stdout)

    def changed(self, path, **changes):
        value = json.loads(path.read_bytes())
        file = self.path / path.name
        file.write_text(json.dumps({**value, **changes}), encoding="utf-8")
        return file

    def reserve(self, now=OBSERVED + 1, request=REQUEST, observation=OBSERVATION, policy=POLICY, status=0):
        return self.call(now, "reserve", self.database, observation, policy, request, status=status)

    def test_offer_start_completion_and_replays_share_the_original_quote(self):
        offer = self.call(OBSERVED + 1, "offer", OBSERVATION, POLICY)
        self.assertEqual((offer["state"], offer["slots"], offer["network"]), ("eligible", 1, False))
        self.assertEqual((offer["observed_cpu_ns"], offer["worker_cpu_limit_ns"]), (5_500_000, 1_000_000_000))
        self.assertEqual(offer["expires_at_unix_ms"], OBSERVED + 30_000)
        self.assertEqual(offer["offer_id"], json.loads(REQUEST.read_bytes())["offer_id"])
        self.assertEqual(list(self.path.iterdir()), [])
        reserved = self.reserve()
        self.assertEqual((reserved["state"], reserved["guard"]["decision"], reserved["start_authorized"]),
                         ("reserved", "approved", False))
        self.assertEqual(self.reserve(OBSERVED + 2), reserved)
        original = self.database.read_bytes()
        self.assertEqual(self.call(OBSERVED + 2, "status", self.database, LEASE), reserved)
        self.assertEqual(self.database.read_bytes(), original)
        started = self.call(OBSERVED + 3, "start", self.database, LEASE)
        self.assertEqual((started["state"], started["start_authorized"], started["run_deadline_unix_ms"]),
                         ("running", True, OBSERVED + 3003))
        self.assertEqual(self.call(OBSERVED + 4, "start", self.database, LEASE),
                         dict(started, start_authorized=False))
        completed = self.call(OBSERVED + 105, "finish", self.database, COMPLETION)
        self.assertEqual((completed["state"], completed["result"]["result_u32"]), ("completed", 8_388_625))
        self.assertEqual(completed["ledger"], {"estimated_cost_tinybar": "6", "metered_cost_estimate_tinybar": "6",
                                              "realized_cost_tinybar": None})
        self.assertEqual(completed["guard"]["maximum_cost_tinybar"], "1000")
        self.assertEqual(self.call(OBSERVED + 60_000, "finish", self.database, COMPLETION), completed)
        self.assertEqual(self.reserve(OBSERVED + 60_000), completed)
        self.assertEqual(self.call(OBSERVED + 60_001, "start", self.database, LEASE), completed)
        wrong_terms = self.changed(REQUEST, seed=18)
        self.assertEqual(self.reserve(OBSERVED + 60_002, request=wrong_terms, status=1)["reason"], "lease_conflict")
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT lease_id,state FROM compute_leases").fetchall(), [(LEASE, "completed")])
            self.assertEqual(db.execute("SELECT name FROM sqlite_schema WHERE name LIKE '%payment%'").fetchall(), [])

    def test_guard_rejects_expired_observation_and_budget_below_hard_cost(self):
        future = self.call(OBSERVED - 1, "offer", OBSERVATION, POLICY, status=1)
        self.assertEqual(future["reason"], "observation_in_future")
        self.assertEqual(self.reserve(OBSERVED + 30_000, status=1)["reason"], "offer_expired")
        too_cheap = self.changed(REQUEST, max_cost_tinybar="6")
        denied = self.reserve(request=too_cheap, status=1)
        self.assertEqual((denied["reason"], denied["guard"]["estimated_cost_tinybar"],
                          denied["guard"]["maximum_cost_tinybar"]), ("request_cost_ceiling", "6", "1000"))
        owner_policy = self.changed(POLICY, max_cost_tinybar="999")
        offer = self.call(OBSERVED, "offer", OBSERVATION, owner_policy, status=1)
        self.assertEqual(offer["reason"], "owner_cost_ceiling")
        request = self.changed(REQUEST, offer_id=offer["offer_id"])
        self.assertEqual(self.reserve(request=request, policy=owner_policy, status=1)["reason"], "owner_cost_ceiling")
        too_late = self.changed(REQUEST, deadline_unix_ms=OBSERVED + 3000)
        self.assertEqual(self.reserve(request=too_late, status=1)["reason"], "insufficient_start_window")
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM compute_leases").fetchone(), (0,))

    def test_scope_and_fixed_profile_fail_closed_without_creating_a_lease(self):
        for changes, reason in [
            ({"vcpus": 2}, "invalid_lease_request"), ({"seed": True}, "invalid_lease_request"),
            ({"seed": 2**32}, "invalid_lease_request"), ({"scope": "live"}, "invalid_lease_request"),
            ({"service": "compute.custom"}, "unsupported_profile"),
            ({"manifest_sha256": "0" * 64}, "unsupported_profile"),
            ({"offer_id": "0" * 64}, "offer_mismatch"),
        ]:
            with self.subTest(changes=changes):
                request = self.changed(REQUEST, **changes)
                self.assertEqual(self.reserve(request=request, status=1)["reason"], reason)
        observed = json.loads(OBSERVATION.read_bytes())
        for fields in ({"result_u32": 0}, {"worker_cpu_ns": 1_000_000_001}, {"wall_ns": 3_000_000_001},
                       {"wall_ns": 1}, {"status": "unavailable"}):
            report = dict(observed["report"], **fields)
            path = self.changed(OBSERVATION, report=report)
            invalid = self.call(OBSERVED, "offer", path, POLICY, status=1)
            self.assertEqual(invalid["reason"], "invalid_probe_report")
        duplicate = self.path / "ambiguous.json"
        duplicate.write_text(REQUEST.read_text().replace("{", '{"lease_id":"duplicate",', 1))
        self.assertEqual(self.reserve(request=duplicate, status=1)["reason"], "ambiguous_json")
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM compute_leases").fetchone(), (0,))

    def test_offer_expires_between_reservation_and_start(self):
        self.reserve()
        expired = self.call(OBSERVED + 30_000, "start", self.database, LEASE, status=1)
        self.assertEqual((expired["state"], expired["reason"], expired["start_authorized"]),
                         ("expired", "start_window_elapsed", False))
        self.assertEqual(self.reserve(OBSERVED + 30_001), expired)
        self.assertEqual(self.call(OBSERVED + 30_002, "recover", self.database, LEASE), expired)

    def test_worker_disconnect_or_missing_completion_never_reissues_start(self):
        for explicit in (False, True):
            with self.subTest(explicit=explicit):
                self.database = self.path / f"worker-{explicit}.sqlite3"
                self.reserve()
                self.assertTrue(self.call(OBSERVED + 2, "start", self.database, LEASE)["start_authorized"])
                self.assertFalse(self.call(OBSERVED + 3, "start", self.database, LEASE)["start_authorized"])
                if explicit:
                    lost = self.call(OBSERVED + 4, "disconnect", self.database, LEASE)
                    self.assertEqual(lost["reason"], "worker_disconnected")
                    self.assertEqual(self.call(OBSERVED + 5, "disconnect", self.database, LEASE), lost)
                else:
                    self.assertEqual(self.call(OBSERVED + 3001, "recover", self.database, LEASE)["state"], "running")
                    lost = self.call(OBSERVED + 3002, "recover", self.database, LEASE)
                    self.assertEqual(lost["reason"], "completion_deadline_elapsed")
                self.assertEqual(lost["state"], "worker_lost")
                self.assertIsNone(lost["ledger"]["realized_cost_tinybar"])
                self.assertIsNone(lost["result"])
                self.assertEqual(self.call(OBSERVED + 3100, "finish", self.database, COMPLETION, status=1), lost)
                self.assertEqual(self.call(OBSERVED + 3200, "start", self.database, LEASE, status=1), lost)
                other = self.changed(REQUEST, lease_id="second-lease")
                self.assertEqual(self.reserve(OBSERVED + 3300, request=other, status=1)["reason"],
                                 "offer_already_reserved")
                fresh = self.changed(OBSERVATION, observed_at_unix_ms=OBSERVED + 3300)
                offer = self.call(OBSERVED + 3300, "offer", fresh, POLICY)
                request = self.changed(REQUEST, offer_id=offer["offer_id"], lease_id="fresh-offer")
                next_lease = self.reserve(OBSERVED + 3300, request=request, observation=fresh)
                self.assertEqual((next_lease["state"], next_lease["lease_id"]), ("reserved", "fresh-offer"))

    def test_completion_must_match_the_started_lease_and_cannot_rewrite_result(self):
        self.reserve()
        self.assertEqual(self.call(OBSERVED + 2, "finish", self.database, COMPLETION, status=1)["reason"],
                         "lease_not_running")
        self.call(OBSERVED + 3, "start", self.database, LEASE)
        self.assertEqual(self.call(OBSERVED + 3, "finish", self.database, COMPLETION, status=1)["reason"],
                         "completion_time_mismatch")
        wrong_offer = self.changed(COMPLETION, offer_id="0" * 64)
        self.assertEqual(self.call(OBSERVED + 105, "finish", self.database, wrong_offer, status=1)["reason"],
                         "completion_conflict")
        finished = self.call(OBSERVED + 105, "finish", self.database, COMPLETION)
        altered = deepcopy(json.loads(COMPLETION.read_bytes())["report"])
        altered["worker_cpu_ns"] += 1
        changed = self.changed(COMPLETION, report=altered)
        self.assertEqual(self.call(OBSERVED + 106, "finish", self.database, changed, status=1)["reason"],
                         "completion_conflict")
        self.assertEqual(self.call(OBSERVED + 107, "status", self.database, LEASE), finished)

    def test_concurrent_distinct_offers_share_one_slot_and_status_does_not_create_database(self):
        self.call(OBSERVED, "status", self.database, LEASE, status=2)
        self.assertFalse(self.database.exists())
        other_policy = self.changed(POLICY, offer_ttl_ms=25_000)
        offer = self.call(OBSERVED, "offer", OBSERVATION, other_policy)
        other = self.changed(REQUEST, offer_id=offer["offer_id"], lease_id="compute-demo-002")
        first = self.command(OBSERVED + 1, "reserve", self.database, OBSERVATION, POLICY, REQUEST)
        second = self.command(OBSERVED + 1, "reserve", self.database, OBSERVATION, other_policy, other)
        with subprocess.Popen(first, stdout=subprocess.PIPE, text=True) as a, \
                subprocess.Popen(second, stdout=subprocess.PIPE, text=True) as b:
            results = [json.loads(process.communicate(timeout=5)[0]) for process in (a, b)]
        self.assertCountEqual([row["reason"] for row in results], ["capacity_reserved", "slot_busy"])
        loser = other if results[1]["reason"] == "slot_busy" else REQUEST
        loser_policy = other_policy if loser == other else POLICY
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM compute_leases").fetchone(), (1,))
        self.assertEqual(self.reserve(OBSERVED + 4, request=loser, policy=loser_policy, status=1)["reason"],
                         "slot_busy")
        winner = next(row["lease_id"] for row in results if row["reason"] == "capacity_reserved")
        start = self.command(OBSERVED + 5, "start", self.database, winner)
        with subprocess.Popen(start, stdout=subprocess.PIPE, text=True) as a, \
                subprocess.Popen(start, stdout=subprocess.PIPE, text=True) as b:
            starts = [json.loads(process.communicate(timeout=5)[0]) for process in (a, b)]
        self.assertCountEqual([row["start_authorized"] for row in starts], [True, False])
        self.assertEqual(starts[0]["run_deadline_unix_ms"], starts[1]["run_deadline_unix_ms"])


if __name__ == "__main__":
    unittest.main()
