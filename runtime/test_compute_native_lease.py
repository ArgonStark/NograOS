"""Private acceptance tests for native lease ownership, recovery and the fixed host wire."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
import json
from pathlib import Path
import platform
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import compute_lease as lease
import compute_native_lease as native
import compute_probe as probe


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "contracts/examples/compute-lease"
CLI = ROOT / "runtime/compute_native_lease.py"
LEASE_ID = "compute-demo-001"
PIN = "a" * 64
REPORT = json.loads((EXAMPLES / "completion.json").read_bytes())["report"]
OBSERVATION = json.loads((EXAMPLES / "observation.json").read_bytes())
POLICY = json.loads((EXAMPLES / "owner-policy.json").read_bytes())
REQUEST = json.loads((EXAMPLES / "lease-request.json").read_bytes())
MANIFEST = {
    "version": 1, "id": "compute.sum32.v1", "workload": "sum-descending-u32",
    "iterations": 16777216, "vcpus": 1, "guest_ram_bytes": 16384, "worker_cpu_seconds": 1,
    "wall_seconds": 3, "guest_result_bytes": 4, "network": False, "guest_devices": [],
}


@contextmanager
def ready_probe(directory, pin):
    yield "fixture-image"


class NativeLeaseFixture(unittest.TestCase):
    def setUp(self):
        private = tempfile.TemporaryDirectory()
        self.addCleanup(private.cleanup)
        self.directory = Path(private.name)
        self.database = self.directory / "compute.sqlite3"
        self.now = OBSERVATION["observed_at_unix_ms"] + 1
        self.mono = 100.0
        self.calls = []

    def clock(self):
        return self.now

    def monotonic(self):
        return self.mono

    def reserve(self, *, real_clock=False):
        observation = dict(OBSERVATION, observed_at_unix_ms=native.unix_ms() - 1) if real_clock else OBSERVATION
        offer = lease.build_offer(observation, POLICY)
        request = dict(REQUEST, offer_id=offer["offer_id"],
                       deadline_unix_ms=offer["observed_at_unix_ms"] + 40_000)
        with closing(lease.db_at(self.database, "rwc")) as db:
            db.executescript(lease.SCHEMA)
            return lease.reserve(db, offer, request, native.unix_ms if real_clock else self.clock)

    def run_lease(self, execute, *, prepare=ready_probe, pin=PIN):
        with closing(lease.db_at(self.database, "rw")) as db:
            return native.run_lease(db, LEASE_ID, self.directory, pin, prepare=prepare, execute=execute,
                                    clock=self.clock, monotonic=self.monotonic)

    def good(self, image, seed, deadline):
        self.assertEqual((image, seed), ("fixture-image", 17))
        self.calls.append(seed)
        self.now += 105
        self.mono += 0.105
        return REPORT

    def cli(self, *args, status=0):
        run = subprocess.run([sys.executable, "-B", CLI, *args], check=False, capture_output=True, timeout=5)
        self.assertEqual(run.returncode, status, run.stdout or run.stderr)
        self.assertEqual(run.stderr, b"")
        return json.loads(run.stdout)


class NativeJournalTests(NativeLeaseFixture):
    def test_offer_through_native_result_is_durable_and_view_is_read_only(self):
        reserved = self.reserve()
        complete = self.run_lease(self.good)
        evidence = complete["native"]
        proof = evidence["proof"]
        self.assertEqual(complete["state"], "completed")
        self.assertEqual((proof["lease_id"], proof["deadline_unix_ms"], proof["report"]),
                         (LEASE_ID, reserved["deadline_unix_ms"], REPORT))
        self.assertEqual(proof["run_deadline_unix_ms"] - proof["started_at_unix_ms"], lease.WALL_LIMIT_MS)
        self.assertEqual((proof["manifest_sha256"], proof["binary_sha256"]), (lease.MANIFEST_SHA256, PIN))
        self.assertEqual(evidence["proof_sha256"], native.digest(lease.canonical(proof)))
        self.assertEqual(complete["ledger"], {"estimated_cost_tinybar": "6", "metered_cost_estimate_tinybar": "6",
                                              "realized_cost_tinybar": None})
        before = self.database.read_bytes()
        self.assertEqual(self.cli("view", self.database, LEASE_ID), complete)
        self.assertEqual(self.database.read_bytes(), before)
        self.assertNotIn(str(self.directory), lease.canonical(complete))
        self.assertNotIn("seed", complete)
        self.now += 50_000
        with closing(lease.db_at(self.database, "rw")) as db:
            self.assertEqual(native.run_lease(db, LEASE_ID, "/vanished", PIN, clock=self.clock), complete)
        with self.assertRaisesRegex(lease.Rejected, "native_binary_conflict"):
            self.run_lease(self.good, pin="b" * 64)
        self.assertEqual(self.calls, [17])
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM compute_native_attempts").fetchone(), (1,))
            self.assertEqual(db.execute("SELECT name FROM sqlite_schema WHERE name LIKE '%payment%'").fetchall(), [])
        print(json.dumps({"scope": "native_protocol_fixture", "lease_id": LEASE_ID, "state": complete["state"],
                          "launches": len(self.calls), "proof_sha256": evidence["proof_sha256"],
                          "result_u32": proof["report"]["result_u32"], **complete["ledger"]}))

    def test_concurrent_claim_and_fixture_finisher_cannot_reuse_start(self):
        self.reserve()
        ready = threading.Barrier(2)

        @contextmanager
        def prepare(directory, pin):
            ready.wait(timeout=5)
            yield "fixture-image"

        def execute(image, seed, deadline):
            with closing(lease.db_at(self.database, "rw")) as db:
                body = json.loads((EXAMPLES / "completion.json").read_bytes())
                with self.assertRaisesRegex(lease.Rejected, "native_lease_owned"):
                    lease.advance(db, "finish", LEASE_ID, self.clock, body)
            return self.good(image, seed, deadline)

        with ThreadPoolExecutor(max_workers=2) as pool:
            work = [pool.submit(self.run_lease, execute, prepare=prepare) for _ in range(2)]
            results = [job.result(timeout=8) for job in work]
        self.assertIn("completed", {result["state"] for result in results})
        self.assertTrue(all(result["state"] in ("running", "completed") for result in results))
        self.assertEqual(self.calls, [17])
        self.assertEqual(self.cli("view", self.database, LEASE_ID)["state"], "completed")

    def test_crash_before_commit_is_worker_lost_without_another_launch(self):
        self.reserve()

        def crash(image, seed, deadline):
            self.calls.append(seed)
            raise SystemExit(17)

        with self.assertRaises(SystemExit):
            self.run_lease(crash)
        self.assertEqual(self.run_lease(self.good)["state"], "running")
        self.now += lease.WALL_LIMIT_MS
        self.mono += 3
        with closing(lease.db_at(self.database, "rw")) as db:
            lease.advance(db, "recover", LEASE_ID, self.clock)
        lost = self.run_lease(self.good)
        self.assertEqual((lost["state"], lost["reason"]), ("worker_lost", "completion_deadline_elapsed"))
        self.assertIsNone(lost["native"]["proof"])
        self.assertIsNone(lost["ledger"]["metered_cost_estimate_tinybar"])
        self.assertEqual(self.calls, [17])

    def test_loss_of_acknowledgement_after_commit_replays_verified_result(self):
        self.reserve()
        read_view = native.read_view

        def drop_ack(db, lease_id):
            view = read_view(db, lease_id)
            if view["state"] == "completed":
                raise SystemExit(17)
            return view

        with patch.object(native, "read_view", side_effect=drop_ack), self.assertRaises(SystemExit):
            self.run_lease(self.good)
        replay = self.run_lease(self.good)
        self.assertEqual((replay["state"], replay["native"]["proof"]["report"]), ("completed", REPORT))
        self.assertEqual(self.calls, [17])

    def test_journal_failure_rolls_back_completion_and_proof_together(self):
        self.reserve()
        with closing(lease.db_at(self.database, "rw")) as db:
            db.executescript(native.NATIVE_SCHEMA + """
                CREATE TRIGGER reject_test_proof BEFORE UPDATE OF proof_json ON compute_native_attempts
                BEGIN SELECT RAISE(ABORT, 'fixture journal write failed'); END;
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.run_lease(self.good)
        waiting = self.run_lease(self.good)
        self.assertEqual((waiting["state"], waiting["native"]["proof"], waiting["ledger"]["metered_cost_estimate_tinybar"]),
                         ("running", None, None))
        self.now = waiting["run_deadline_unix_ms"]
        lost = self.run_lease(self.good)
        self.assertEqual((lost["state"], lost["native"]["proof"]), ("worker_lost", None))
        self.assertEqual(self.calls, [17])

    def test_invalid_timeout_and_late_results_are_terminal(self):
        for reason in ("probe_timeout", "invalid_probe_report", "completion_deadline_elapsed", "backend_unavailable"):
            with self.subTest(reason=reason):
                self.database = self.directory / (reason + ".sqlite3")
                self.now = OBSERVATION["observed_at_unix_ms"] + 1
                self.mono = 100
                self.reserve()

                def execute(image, seed, deadline):
                    if reason in ("probe_timeout", "backend_unavailable"):
                        raise lease.Rejected(reason)
                    if reason == "invalid_probe_report":
                        return {**self.good(image, seed, deadline), "result_u32": 0}
                    self.mono = deadline
                    return self.good(image, seed, deadline)

                result = self.run_lease(execute)
                self.assertEqual((result["state"], result["reason"]), ("worker_lost", reason))
                self.assertEqual((result["native"]["proof"], result["ledger"]["realized_cost_tinybar"]), (None, None))
                self.assertEqual(self.run_lease(self.good), result)

    def test_missing_artifact_preserves_reservation_and_missing_view_never_creates_db(self):
        self.cli("view", self.database, LEASE_ID, status=2)
        self.assertFalse(self.database.exists())
        self.reserve(real_clock=True)
        before = self.database.read_bytes()
        absent = self.cli("run", self.database, LEASE_ID, "--probe-dir", self.directory,
                          "--binary-sha256", PIN, status=1)
        self.assertEqual(absent["reason"], "backend_unavailable")
        self.assertEqual(self.database.read_bytes(), before)
        reserved = self.cli("view", self.database, LEASE_ID)
        self.assertEqual((reserved["state"], reserved["native"]), ("reserved", None))


FIXTURE_HOST = r"""
#include <stdint.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    (void)argv;
    if (argc != 1) return 70;
    unsigned char request[68];
    for (size_t used = 0; used < sizeof(request);) {
        ssize_t count = read(0, request + used, sizeof(request) - used);
        if (count <= 0) return 71;
        used += (size_t)count;
    }
    if (memcmp(request, MANIFEST, 64)) return 69;
    if (MODE == 1) sleep(2);
    if (MODE == 2) return 69;
    usleep(12000);
    uint32_t seed;
    memcpy(&seed, request + 64, 4);
    uint32_t result = seed + UINT32_C(8388608);
    uint64_t cpu_ns = UINT64_C(5800000);
    unsigned char output[13] = {0};
    memcpy(output, &result, 4);
    memcpy(output + 4, &cpu_ns, 8);
    size_t size = MODE == 3 ? 13 : 12;
    return write(1, output, size) == (ssize_t)size ? 0 : 70;
}
"""


@unittest.skipUnless((platform.system(), platform.machine()) == ("Linux", "x86_64") and shutil.which("cc"),
                     "the local protocol fixture requires a Linux x86-64 C compiler")
class NativeProtocolTests(NativeLeaseFixture):
    def build_fixture(self, mode=0):
        (self.directory / "manifest.json").write_text(json.dumps(MANIFEST, indent=2) + "\n")
        binary = self.directory / "compute-vm"
        subprocess.run(["cc", "-Wall", "-Wextra", "-Werror", "-x", "c", "-", "-o", binary,
                        f"-DMODE={mode}", f'-DMANIFEST="{lease.MANIFEST_SHA256}"'], check=True, text=True,
                       input=FIXTURE_HOST, capture_output=True, timeout=10)
        return binary, hashlib.sha256(binary.read_bytes()).hexdigest()

    def test_fixed_wire_cli_uses_verified_image_and_commits_the_result(self):
        binary, pin = self.build_fixture()
        self.reserve(real_clock=True)
        with self.assertRaisesRegex(lease.Rejected, "probe_binary_mismatch"):
            with probe.verified_probe(self.directory, PIN):
                self.fail("mismatched hash prepared an executable")
        result = self.cli("run", self.database, LEASE_ID, "--probe-dir", self.directory, "--binary-sha256", pin)
        self.assertEqual((result["state"], result["native"]["proof"]["report"]["result_u32"]),
                         ("completed", 8_388_625))
        self.assertEqual(self.cli("view", self.database, LEASE_ID), result)
        binary.unlink()
        self.assertEqual(self.cli("run", self.database, LEASE_ID, "--probe-dir", self.directory,
                                  "--binary-sha256", pin), result)

    def test_verified_image_survives_source_replacement(self):
        binary, pin = self.build_fixture()
        with probe.verified_probe(self.directory, pin) as image:
            binary.unlink()
            binary.write_bytes(b"not the verified image")
            report = probe.run_probe(image, 0xFFFFFFFF, time.monotonic() + 1)
        self.assertEqual(report["result_u32"], 8_388_607)

    def test_verified_pipe_bounds_timeout_failure_and_extra_output(self):
        for mode, reason in ((1, "probe_timeout"), (2, "backend_unavailable"), (3, "invalid_probe_report")):
            with self.subTest(mode=mode):
                _, pin = self.build_fixture(mode)
                with probe.verified_probe(self.directory, pin) as image:
                    before = time.monotonic()
                    with self.assertRaisesRegex(lease.Rejected, reason):
                        probe.run_probe(image, 17, before + (0.10 if mode == 1 else 1))
                    self.assertLess(time.monotonic() - before, 1)


if __name__ == "__main__":
    unittest.main()
