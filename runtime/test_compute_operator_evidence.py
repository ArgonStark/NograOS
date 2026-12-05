"""Exercise the local market report with actual native view CLI output."""

from contextlib import closing
import json
import platform
import shutil
import subprocess
import unittest

import compute_lease as lease
import compute_native_lease as native
import test_compute_native_lease as fixtures


ROOT = fixtures.ROOT
CLI = ROOT / "runtime/market-operator-readiness.mjs"


class ComputeOperatorTests(fixtures.NativeLeaseFixture):
    def report(self, *entries, status=0, archive=None):
        command = ["node", CLI]
        if entries or archive is not None:
            path = self.directory / "private-operator-archive.json"
            path.write_text(json.dumps({"version": 1, "leases": entries} if archive is None else archive), encoding="utf-8")
            path.chmod(0o600)
            command += ["--compute-evidence", path]
        run = subprocess.run(command, cwd=ROOT, capture_output=True, timeout=8)
        self.assertEqual((run.returncode, run.stderr), (status, b""), run.stdout)
        return json.loads(run.stdout)

    @staticmethod
    def entry(view, pin=fixtures.PIN, source="fixture"):
        return {"source": source, "lease_id": fixtures.LEASE_ID, "approved_binary_sha256": pin,
                "observed_at_unix_ms": native.unix_ms(), "view": view}

    @unittest.skipUnless((platform.system(), platform.machine()) == ("Linux", "x86_64") and shutil.which("cc"),
                         "the local protocol fixture requires a Linux x86-64 C compiler")
    def test_native_cli_replay_projects_private_evidence_without_the_workload_input(self):
        binary, pin = fixtures.NativeProtocolTests.build_fixture(self)
        self.reserve(real_clock=True)
        original = self.cli("run", self.database, fixtures.LEASE_ID, "--probe-dir", self.directory, "--binary-sha256", pin)
        binary.unlink()
        replayed = self.cli("run", self.database, fixtures.LEASE_ID, "--probe-dir", self.directory, "--binary-sha256", pin)
        self.assertEqual(replayed, original)
        view = self.cli("view", self.database, fixtures.LEASE_ID)
        self.assertEqual(view, replayed)
        before = self.database.read_bytes()
        base = self.report()
        self.assertEqual(base["compute"]["status"], "missing")
        self.assertEqual(base["compute"]["leases"], [])
        view["private_host"] = "sensitive-machine-label"
        output = self.report(self.entry(view, pin))
        self.assertEqual(output["services"], base["services"])
        self.assertEqual((output["mainnet_settlement"], output["production_capacity"]), ("not_checked", "not_checked"))
        compute = output["compute"]
        item, = compute["leases"]
        self.assertEqual((item["state"], item["source"], item["replay"]), ("completed", "fixture", "saved_result_only"))
        self.assertEqual(item["proof"], {"state": "verified", "digest_verified": True})
        self.assertEqual(item["timing"], {"cpu_ns": 5_800_000, "wall_ns": view["native"]["proof"]["report"]["wall_ns"]})
        self.assertEqual(item["cost"], {"rate_tinybar_per_cpu_second": "1000", "reservation_estimate_tinybar": "6",
                                        "metered_estimate_tinybar": "6",
                                        "maximum_exposure_tinybar": "1000", "realized_cost_tinybar": None})
        self.assertEqual((compute["purchase_enabled"], compute["start_authorized"], compute["realized_cost_tinybar"]),
                         (False, False, None))
        self.assertEqual(compute["profile"]["guest_ram_bytes"], 16_384)
        for secret in (pin, str(self.directory), fixtures.LEASE_ID, view["offer_id"], view["native"]["proof_sha256"],
                       "8388625", "result_u32", "seed", "request_sha256", "sensitive-machine-label"):
            self.assertNotIn(secret, json.dumps(compute))
        self.assertEqual(self.database.read_bytes(), before)

    def test_proof_digest_identity_and_execution_deadline_fail_closed(self):
        self.reserve()
        self.run_lease(self.good)
        source = self.cli("view", self.database, fixtures.LEASE_ID)
        cases = ("proof_digest_mismatch", "lease_identity_mismatch", "proof_expired", "binary_pin_mismatch")
        for expected in cases:
            with self.subTest(expected=expected):
                view = json.loads(json.dumps(source))
                entry = self.entry(view)
                native_view = view["native"]
                proof = native_view["proof"]
                if expected == "proof_digest_mismatch":
                    proof["report"]["worker_cpu_ns"] += 1
                elif expected == "lease_identity_mismatch":
                    proof["lease_id"] = "other-private-lease"
                    native_view["proof_sha256"] = native.digest(lease.canonical(proof))
                elif expected == "proof_expired":
                    proof["completed_at_unix_ms"] = view["ended_at_unix_ms"] = view["run_deadline_unix_ms"]
                    native_view["proof_sha256"] = native.digest(lease.canonical(proof))
                else:
                    entry["approved_binary_sha256"] = "f" * 64
                output = self.report(entry, status=1)["compute"]
                item, = output["leases"]
                self.assertEqual((output["status"], item["reason"], item["replay"]), ("error", expected, "blocked"))
                self.assertFalse(item["proof"]["digest_verified"])
                self.assertNotIn("timing", item)
                self.assertNotIn("cost", item)
        with closing(lease.db_at(self.database, "rw")) as db, db:
            db.execute("UPDATE compute_native_attempts SET proof_sha256=?", ("b" * 64,))
        rejected_view = self.cli("view", self.database, fixtures.LEASE_ID, status=1)
        invalid, = self.report(self.entry(rejected_view), status=1)["compute"]["leases"]
        self.assertEqual((invalid["reason"], invalid["replay"]), ("native_evidence_inconsistent", "blocked"))

    def test_deadlines_and_worker_loss_keep_distinct_states_without_journal_writes(self):
        self.reserve()
        saved = self.cli("view", self.database, fixtures.LEASE_ID)
        before = self.database.read_bytes()
        expired, = self.report(self.entry(saved))["compute"]["leases"]
        self.assertEqual((expired["status"], expired["state"], expired["reason"], expired["replay"]),
                         ("expired", "reserved", "capacity_expired", "no_start"))
        self.assertEqual(self.database.read_bytes(), before)

        def disconnected(*_):
            raise SystemExit(17)

        with self.assertRaises(SystemExit):
            self.run_lease(disconnected)
        running = self.cli("view", self.database, fixtures.LEASE_ID)
        overdue, = self.report(self.entry(running))["compute"]["leases"]
        self.assertEqual((overdue["state"], overdue["reason"], overdue["replay"]),
                         ("running", "run_deadline_elapsed", "recover_original_lease"))
        self.now += lease.WALL_LIMIT_MS
        with closing(lease.db_at(self.database, "rw")) as db:
            lease.advance(db, "recover", fixtures.LEASE_ID, self.clock)
        lost = self.cli("view", self.database, fixtures.LEASE_ID)
        failed, = self.report(self.entry(lost))["compute"]["leases"]
        self.assertEqual((failed["state"], failed["status"], failed["replay"]),
                         ("worker_lost", "unavailable", "terminal_no_restart"))
        self.assertIsNone(failed["timing"])
        self.assertIsNone(failed["cost"]["metered_estimate_tinybar"])

    def test_archive_label_is_attributed_without_changing_purchase_or_ledger_and_duplicates_fail(self):
        self.reserve()
        self.run_lease(self.good)
        view = self.cli("view", self.database, fixtures.LEASE_ID)
        entry = self.entry(view, source="kvm_operator_archive")
        # Exercise the label and schema with test data. This run does not access KVM.
        output = self.report(entry)["compute"]
        item, = output["leases"]
        self.assertEqual((item["source"], item["proof"]["state"]), ("kvm_operator_archive", "verified"))
        self.assertFalse(output["purchase_enabled"])
        self.assertIsNone(output["realized_cost_tinybar"])
        duplicate = self.report(entry, entry, status=1)["compute"]
        self.assertEqual([item["reason"] for item in duplicate["leases"]], ["duplicate_lease_identity"] * 2)

    def test_broken_versioned_input_is_a_compute_only_error(self):
        baseline = self.report()
        invalid = self.report(status=1, archive={"version": 2, "leases": []})
        self.assertEqual(invalid["compute"]["reason"], "invalid_compute_archive")
        self.assertEqual(invalid["services"], baseline["services"])


if __name__ == "__main__":
    unittest.main()
