import io
import json
import os
from contextlib import closing, redirect_stdout
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import compute_resource_market as cr  # noqa: E402
from compute_lease import GUEST_RAM_BYTES, MANIFEST_SHA256, SCOPE, SERVICE, Rejected  # noqa: E402

NOW = 1_700_000_000_000
KEY_HEX = "11" * 32
KEY = {"version": 1, "scope": SCOPE, "operator_id": "operator-a", "hmac_key_hex": KEY_HEX}


def make_supply(cpu=5000, ram=64 * GUEST_RAM_BYTES, measured=NOW - 1000, key_hex=KEY_HEX, **extra):
    body = {"version": 1, "scope": SCOPE, "operator_id": "operator-a", "measurement": "operator_measured",
            "measured_at_unix_ms": measured, "service": SERVICE, "manifest_sha256": MANIFEST_SHA256,
            "cpu_millicores": cpu, "ram_bytes": ram, **extra}
    body["signature_hmac_sha256"] = cr.sign_supply(body, key_hex)
    return body


def make_policy(**overrides):
    policy = {"version": 1, "scope": SCOPE, "rate_tinybar_per_cpu_second": "7",
              "rate_tinybar_per_mib_second": "3", "idle_reserve_cpu_millicores": 1000,
              "idle_reserve_ram_bytes": GUEST_RAM_BYTES, "max_hold_ms": 3000, "supply_max_age_ms": 60_000,
              "buyer_budget_tinybar": "1000"}
    policy.update(overrides)
    return policy


def make_request(offer, rid="r1", buyer="buyer-a", slots=1, hold=3000, max_cost="100", **extra):
    return {"version": 1, "scope": SCOPE, "reservation_id": rid, "buyer_id": buyer, "offer_id": offer["offer_id"],
            "service": SERVICE, "manifest_sha256": MANIFEST_SHA256, "slots": slots, "hold_ms": hold,
            "max_cost_tinybar": max_cost, "deadline_unix_ms": NOW + 10_000, **extra}


class MarketTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "market.sqlite3")
        self.db = cr.db_at(self.path, "rwc")
        self.db.executescript(cr.SCHEMA)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def reserve(self, offer, request, now=NOW):
        cr.check_request(request)
        return cr.reserve(self.db, offer, request, lambda: now)

    def rejected(self, fn, *args):
        with self.assertRaises(Rejected) as ctx:
            fn(*args)
        return str(ctx.exception)

    def test_two_resource_charges_use_exact_ceil(self):
        offer = cr.build_offer(make_supply(), make_policy(), KEY)
        view = self.reserve(offer, make_request(offer))
        self.assertEqual(view["units"], {"cpu_ms": 1000, "memory_byte_seconds": 49152})
        self.assertEqual(view["charges"]["cpu_tinybar"], "7")
        self.assertEqual(view["charges"]["memory_tinybar"], "1")
        self.assertEqual(view["charges"]["total_tinybar"], "8")
        self.assertEqual(view["ledger"], {"payment_executed": False, "realized_cost_tinybar": None})
        short = cr.quote(offer, 1, 1)
        self.assertEqual(short["memory_byte_seconds"], 17)
        self.assertEqual(short["memory_charge_tinybar"], 1)
        priced = cr.quote(cr.build_offer(make_supply(), make_policy(rate_tinybar_per_mib_second="1048576",
                                                                    rate_tinybar_per_cpu_second="1001"), KEY), 2, 1000)
        self.assertEqual(priced["cpu_charge_tinybar"], 2002)
        self.assertEqual(priced["memory_charge_tinybar"], 2 * GUEST_RAM_BYTES)

    def test_idle_reserve_limits_sellable_supply(self):
        offer = cr.build_offer(make_supply(cpu=3500), make_policy(), KEY)
        self.assertEqual(offer["sellable"]["slots"], 2)
        exhausted = cr.build_offer(make_supply(cpu=1000), make_policy(), KEY)
        self.assertEqual(cr.offer_reason(exhausted, NOW), "no_sellable_capacity")

    def run_concurrent(self, offer, count):
        reasons, barrier = [], threading.Barrier(count)
        lock = threading.Lock()

        def worker(index):
            with closing(cr.db_at(self.path, "rw")) as db:
                barrier.wait()
                try:
                    cr.reserve(db, offer, make_request(offer, rid=f"c{index}", buyer=f"b{index}"), lambda: NOW)
                    outcome = "reserved"
                except Rejected as error:
                    outcome = str(error)
            with lock:
                reasons.append(outcome)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(count)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        return reasons

    def test_concurrent_cpu_admission(self):
        offer = cr.build_offer(make_supply(cpu=5000), make_policy(), KEY)
        reasons = self.run_concurrent(offer, 8)
        self.assertEqual(reasons.count("reserved"), 4)
        self.assertEqual(reasons.count("cpu_capacity_exhausted"), 4)
        self.assertEqual(cr.usage(self.db, NOW)["millicores"], 4000)

    def test_concurrent_ram_admission(self):
        offer = cr.build_offer(make_supply(cpu=100_000, ram=3 * GUEST_RAM_BYTES), make_policy(), KEY)
        reasons = self.run_concurrent(offer, 6)
        self.assertEqual(reasons.count("reserved"), 2)
        self.assertEqual(reasons.count("ram_capacity_exhausted"), 4)

    def test_capacity_is_aggregate_across_offers(self):
        first = cr.build_offer(make_supply(cpu=2000), make_policy(), KEY)
        second = cr.build_offer(make_supply(cpu=2000, measured=NOW - 500), make_policy(), KEY)
        self.reserve(first, make_request(first))
        self.assertEqual(self.rejected(self.reserve, second, make_request(second, rid="r2")),
                         "cpu_capacity_exhausted")

    def test_duplicate_ids_are_idempotent_and_conflicting(self):
        offer = cr.build_offer(make_supply(), make_policy(), KEY)
        first = self.reserve(offer, make_request(offer))
        self.assertEqual(self.reserve(offer, make_request(offer), NOW + 5), first)
        self.assertEqual(self.rejected(self.reserve, offer, make_request(offer, slots=2)), "reservation_conflict")
        self.assertEqual(self.rejected(self.reserve, offer, make_request(offer, buyer="buyer-b")),
                         "reservation_buyer_conflict")
        self.assertEqual(cr.usage(self.db, NOW)["slots"], 1)

    def test_wrong_buyer_cannot_view_or_release(self):
        offer = cr.build_offer(make_supply(), make_policy(), KEY)
        self.reserve(offer, make_request(offer))
        self.assertEqual(self.rejected(cr.owned, self.db, "r1", "buyer-b"), "buyer_mismatch")
        self.assertEqual(self.rejected(cr.release, self.db, "r1", "buyer-b", lambda: NOW), "buyer_mismatch")
        self.assertEqual(cr.view(cr.owned(self.db, "r1", "buyer-a"))["state"], "reserved")
        self.assertEqual(self.rejected(cr.owned, self.db, "missing", "buyer-a"), "reservation_unknown")

    def test_exhausted_budgets(self):
        offer = cr.build_offer(make_supply(), make_policy(buyer_budget_tinybar="16"), KEY)
        with self.assertRaises(Rejected) as ctx:
            self.reserve(offer, make_request(offer, max_cost="7"))
        self.assertEqual(str(ctx.exception), "request_cost_ceiling")
        self.assertEqual(ctx.exception.details["quote"]["total_tinybar"], "8")
        self.reserve(offer, make_request(offer, rid="a1"))
        self.reserve(offer, make_request(offer, rid="a2"))
        self.assertEqual(self.rejected(self.reserve, offer, make_request(offer, rid="a3")), "buyer_budget_exhausted")
        self.reserve(offer, make_request(offer, rid="b1", buyer="buyer-b"))

    def test_time_ceilings(self):
        offer = cr.build_offer(make_supply(), make_policy(max_hold_ms=1000), KEY)
        self.assertEqual(self.rejected(self.reserve, offer, make_request(offer)), "hold_time_ceiling")
        late = make_request(offer, hold=1000)
        late["deadline_unix_ms"] = NOW + 999
        self.assertEqual(self.rejected(self.reserve, offer, late), "insufficient_window")
        bad = make_request(offer, hold=5000)
        self.assertEqual(self.rejected(cr.check_request, bad), "invalid_reservation_request")

    def test_lease_expiry_frees_capacity(self):
        offer = cr.build_offer(make_supply(cpu=2000), make_policy(), KEY)
        self.reserve(offer, make_request(offer))
        self.assertEqual(self.rejected(self.reserve, offer, make_request(offer, rid="r2")), "cpu_capacity_exhausted")
        self.assertEqual(cr.view(cr.find(self.db, "r1"), NOW + 3000)["state"], "expired")
        later = self.reserve(offer, make_request(offer, rid="r2"), NOW + 3000)
        self.assertEqual(later["state"], "reserved")
        expired = cr.view(cr.find(self.db, "r1"))
        self.assertEqual((expired["state"], expired["reason"], expired["ended_at_unix_ms"]),
                         ("expired", "hold_elapsed", NOW + 3000))
        self.assertEqual(cr.release(self.db, "r1", "buyer-a", lambda: NOW + 4000)["state"], "expired")

    def test_release_frees_capacity_and_is_idempotent(self):
        offer = cr.build_offer(make_supply(cpu=2000), make_policy(), KEY)
        self.reserve(offer, make_request(offer))
        released = cr.release(self.db, "r1", "buyer-a", lambda: NOW + 10)
        self.assertEqual((released["state"], released["ended_at_unix_ms"]), ("released", NOW + 10))
        self.assertEqual(cr.release(self.db, "r1", "buyer-a", lambda: NOW + 20), released | {"ended_at_unix_ms": NOW + 10})
        self.assertEqual(self.reserve(offer, make_request(offer, rid="r2"), NOW + 30)["state"], "reserved")
        self.assertEqual(self.rejected(cr.release, self.db, "r2", "buyer-a", lambda: NOW), "clock_regression")

    def test_supply_must_be_signed_fresh_and_measured(self):
        policy = make_policy()
        self.assertEqual(self.rejected(cr.build_offer, make_supply(key_hex="22" * 32), policy, KEY),
                         "supply_signature_invalid")
        tampered = make_supply()
        tampered["cpu_millicores"] += 1000
        self.assertEqual(self.rejected(cr.build_offer, tampered, policy, KEY), "supply_signature_invalid")
        unmeasured = make_supply()
        unmeasured["measurement"] = "advertised"
        unmeasured["signature_hmac_sha256"] = cr.sign_supply(unmeasured, KEY_HEX)
        self.assertEqual(self.rejected(cr.build_offer, unmeasured, policy, KEY), "invalid_supply")
        stale = cr.build_offer(make_supply(measured=NOW - 60_000), policy, KEY)
        self.assertEqual(self.rejected(self.reserve, stale, make_request(stale)), "supply_stale")
        future = cr.build_offer(make_supply(measured=NOW + 1), policy, KEY)
        self.assertEqual(self.rejected(self.reserve, future, make_request(future)), "supply_in_future")
        edge = cr.build_offer(make_supply(measured=NOW - 58_000), policy, KEY)
        self.assertEqual(self.rejected(self.reserve, edge, make_request(edge)), "supply_freshness_window")

    def test_arbitrary_workloads_unavailable(self):
        offer = cr.build_offer(make_supply(), make_policy(), KEY)
        for extra in ({"code": "print(1)"}, {"guest_disk": "x.img"}, {"network": True}, {"raw_device": "/dev/kvm"}):
            self.assertEqual(self.rejected(cr.check_request, make_request(offer, **extra)), "workload_unavailable")
        other = make_request(offer)
        other["service"] = "compute.arbitrary.v1"
        self.assertEqual(self.rejected(cr.check_request, other), "workload_unavailable")
        self.assertEqual(self.rejected(self.reserve, offer, make_request(offer, max_cost="100") | {"offer_id": "0" * 64}),
                         "offer_mismatch")


class CliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        for name, body in (("supply", make_supply(cpu=2000)), ("policy", make_policy()), ("key", KEY)):
            (self.root / f"{name}.json").write_text(json.dumps(body))
        self.db = str(self.root / "market.sqlite3")

    def tearDown(self):
        self.tmp.cleanup()

    def run_cli(self, *argv, now=NOW):
        out = io.StringIO()
        with redirect_stdout(out):
            code = cr.main(["--fixture-now-ms", str(now), *argv])
        return code, json.loads(out.getvalue())

    def inputs(self):
        return [str(self.root / f"{name}.json") for name in ("supply", "policy", "key")]

    def test_staging_flow(self):
        code, ready = self.run_cli("readiness", *self.inputs(), "--database", self.db)
        self.assertEqual((code, ready["state"], ready["free_slots"], ready["endpoint_exposed"]), (0, "ready", 1, False))
        code, offer = self.run_cli("offer", *self.inputs())
        self.assertEqual((code, offer["state"], offer["arbitrary_workloads"]), (0, "eligible", "unavailable"))
        request = self.root / "request.json"
        request.write_text(json.dumps(make_request(offer)))
        code, reserved = self.run_cli("reserve", self.db, *self.inputs(), str(request))
        self.assertEqual((code, reserved["state"], reserved["charges"]["total_tinybar"]), (0, "reserved", "8"))
        code, again = self.run_cli("reserve", self.db, *self.inputs(), str(request))
        self.assertEqual((code, again), (0, reserved))
        code, ready = self.run_cli("readiness", *self.inputs(), "--database", self.db)
        self.assertEqual((code, ready["state"], ready["reason"]), (1, "unavailable", "capacity_exhausted"))
        self.assertEqual((ready["free_slots"], ready["active"]["slots"]), (0, 1))
        code, wrong = self.run_cli("view", self.db, "r1", "buyer-b")
        self.assertEqual((code, wrong["reason"]), (1, "buyer_mismatch"))
        code, seen = self.run_cli("view", self.db, "r1", "buyer-a", now=NOW + 1)
        self.assertEqual((code, seen["state"]), (0, "reserved"))
        code, released = self.run_cli("release", self.db, "r1", "buyer-a", now=NOW + 2)
        self.assertEqual((code, released["state"]), (0, "released"))

    def test_cli_rejections(self):
        code, stale = self.run_cli("offer", *self.inputs(), now=NOW + 120_000)
        self.assertEqual((code, stale["reason"]), (1, "supply_stale"))
        code, missing = self.run_cli("view", self.db, "r1", "buyer-a")
        self.assertEqual(code, 2)
        code, bad = self.run_cli("view", self.db, "bad id", "buyer-a")
        self.assertEqual((code, bad["reason"]), (1, "invalid_identity"))
        (self.root / "dup.json").write_text('{"version":1,"version":1}')
        code, dup = self.run_cli("offer", str(self.root / "dup.json"), *self.inputs()[1:])
        self.assertEqual((code, dup["reason"]), (1, "ambiguous_json"))


if __name__ == "__main__":
    unittest.main()
