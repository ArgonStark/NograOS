"""Loopback component tests for the private two-device compute path.

Fixture semantics: the transport is an in-process byte loopback that hands the exact request bytes to the
seller's forced-command handler with a seller-injected buyer identity, standing in for authenticated SSH.
The executor is synthetic and deterministic (fixed report for seed 17, fixed clock advance). No KVM, no SSH,
no network and no funds are involved. Results here are source "fixture", never operator evidence.
"""

from contextlib import contextmanager
from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import compute_lease as lease
import compute_market_buyer as buyer
import compute_market_seller as seller
from compute_native_lease import digest


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "contracts/examples/compute-lease"
REPORT = json.loads((EXAMPLES / "completion.json").read_bytes())["report"]
OBSERVATION = json.loads((EXAMPLES / "observation.json").read_bytes())
CEILING = json.loads((EXAMPLES / "lease-request.json").read_bytes())["max_cost_tinybar"]
PIN = "a" * 64


@contextmanager
def ready_probe(directory, pin):
    yield "fixture-image"


class MarketLoopbackTests(unittest.TestCase):
    def setUp(self):
        private = tempfile.TemporaryDirectory()
        self.addCleanup(private.cleanup)
        self.dir = Path(private.name)
        self.config = self.dir / "seller.json"
        self.observation = self.dir / "observation.json"
        self.observation.write_text(lease.canonical(OBSERVATION))
        self.config.write_text(json.dumps({
            "version": 1, "scope": "staging_fixture", "database": str(self.dir / "seller.sqlite3"),
            "observation": str(self.observation), "owner_policy": str(EXAMPLES / "owner-policy.json"),
            "probe_dir": str(self.dir), "binary_sha256": PIN, "buyers": ["buyer-a", "buyer-b"]}))
        self.now = OBSERVATION["observed_at_unix_ms"] + 1
        self.calls = []

    def clock(self):
        return self.now

    def execute(self, image, seed, deadline):
        self.assertEqual(image, "fixture-image")
        self.calls.append(seed)
        self.now += 105
        return REPORT

    def link(self, identity):
        return lambda raw: seller.serve_raw(raw, self.config, identity, prepare=ready_probe,
                                            execute=self.execute, clock=self.clock)[0]

    def terms(self, *, identity="buyer-a", order_id="order-1", seed=17, ceiling=CEILING, offer=None):
        if offer is None:
            offer = buyer.fetch_offer(self.link(identity))["offer"]
        return {"buyer_id": identity, "offer": offer, "order_id": order_id, "seed": seed,
                "ceiling": ceiling, "binary_sha256": PIN}

    def order(self, identity="buyer-a", **terms):
        return buyer.place_order(self.link(identity), **self.terms(identity=identity, **terms))

    def test_round_trip_owner_bound_result_and_replay(self):
        offer = buyer.fetch_offer(self.link("buyer-a"))
        self.assertEqual(offer["state"], "eligible")
        result = self.order()
        self.assertEqual((result["state"], result["buyer_id"], result["order_id"]), ("completed", "buyer-a", "order-1"))
        self.assertEqual(result["proof"]["report"]["result_u32"], 8_388_625)
        self.assertEqual(result["proof"]["binary_sha256"], PIN)
        self.assertEqual(self.order(), result)
        terms = self.terms(offer=offer["offer"])
        self.assertEqual(buyer.fetch_result(self.link("buyer-a"), **terms), result)
        self.now += 600_000
        self.observation.write_text(lease.canonical(dict(OBSERVATION, observed_at_unix_ms=self.now)))
        self.assertEqual(buyer.place_order(self.link("buyer-a"), **terms), result)
        self.observation.unlink()
        self.assertEqual(buyer.fetch_result(self.link("buyer-a"), **terms), result)
        self.assertEqual(self.calls, [17])

    def test_wrong_buyer_and_unauthorized_key(self):
        self.order()
        with self.assertRaisesRegex(lease.Rejected, "lease_unknown"):
            buyer.fetch_result(self.link("buyer-b"), **self.terms(identity="buyer-b"))
        with self.assertRaisesRegex(lease.Rejected, "offer_already_reserved"):
            self.order("buyer-b")
        with self.assertRaisesRegex(lease.Rejected, "buyer_not_authorized"):
            buyer.fetch_offer(self.link("buyer-z"))
        with self.assertRaisesRegex(lease.Rejected, "lease_unknown"):
            buyer.fetch_result(self.link("buyer-a"), **self.terms(order_id="unknown"))
        self.assertEqual(self.calls, [17])

    def test_dedup_conflict_ceiling_and_stale_offer(self):
        with self.assertRaisesRegex(lease.Rejected, "request_cost_ceiling"):
            self.order(order_id="cheap", ceiling="1")
        self.order()
        with self.assertRaisesRegex(lease.Rejected, "lease_conflict"):
            self.order(seed=18)
        self.config.write_text(self.config.read_text().replace("seller.sqlite3", "stale.sqlite3"))
        terms = self.terms(order_id="late")
        self.now += 600_000
        with self.assertRaisesRegex(lease.Rejected, "offer_expired"):
            buyer.place_order(self.link("buyer-a"), **terms)
        self.assertEqual(self.calls, [17])

    def test_request_validation(self):
        for raw, reason in ((b'{"version":1,"op":"offer","op":"offer"}', "invalid_market_request"),
                            (b'{"version":1,"op":"exec","cmd":"sh"}', "invalid_market_request"),
                            (b'{"version":1,"op":"offer","guest":"x"}', "invalid_market_request"),
                            (b'{"version":1,"op":"order","order_id":"../x","offer_id":"' + b"0" * 64
                             + b'","seed":17,"max_cost_tinybar":"10"}', "invalid_order"),
                            (b"\xff", "invalid_market_request"), (b"x" * 5000, "invalid_market_request")):
            with self.subTest(reason=reason):
                out, code = seller.serve_raw(raw, self.config, "buyer-a", prepare=ready_probe,
                                             execute=self.execute, clock=self.clock)
                self.assertEqual((json.loads(out)["reason"], code), (reason, 1))
        with self.assertRaisesRegex(lease.Rejected, "offer_mismatch"):
            terms = self.terms()
            buyer.place_order(self.link("buyer-a"), **dict(terms, offer=dict(terms["offer"], offer_id="0" * 64)))
        self.assertEqual(self.calls, [])

    def test_buyer_rejects_tampered_or_misbound_results(self):
        result = self.order()
        terms = self.terms()
        forged = dict(result, buyer_id="buyer-b")
        with self.assertRaisesRegex(lease.Rejected, "result_binding_mismatch"):
            buyer.verify_result(forged, **terms)
        with self.assertRaisesRegex(lease.Rejected, "result_owner_mismatch"):
            buyer.verify_result(result, **dict(terms, buyer_id="buyer-b"))
        with self.assertRaisesRegex(lease.Rejected, "proof_mismatch"):
            buyer.verify_result(result, **dict(terms, binary_sha256="b" * 64))
        with self.assertRaisesRegex(lease.Rejected, "proof_mismatch"):
            buyer.verify_result(result, **dict(terms, seed=18))
        for field, value, reason in (
                ("request_sha256", "0" * 64, "proof_mismatch"),
                ("completed_at_unix_ms", result["proof"]["run_deadline_unix_ms"], "proof_deadline_mismatch")):
            forged = deepcopy(result)
            forged["proof"][field] = value
            forged["proof_sha256"] = digest(lease.canonical(forged["proof"]))
            del forged["binding_sha256"]
            forged["binding_sha256"] = digest(lease.canonical(forged))
            with self.assertRaisesRegex(lease.Rejected, reason):
                buyer.verify_result(forged, **terms)

    def test_forced_command_refuses_exec_channel(self):
        script = Path(__file__).with_name("compute_market_seller.py")
        env = dict(os.environ, SSH_ORIGINAL_COMMAND="sh -c id")
        run = subprocess.run([sys.executable, "-B", script, "--buyer", "buyer-a", self.config], env=env,
                             input=b'{"version":1,"op":"offer"}', capture_output=True, timeout=10, check=False)
        self.assertEqual((run.returncode, json.loads(run.stdout)["reason"]), (1, "exec_channel_refused"))
        env.pop("SSH_ORIGINAL_COMMAND")
        run = subprocess.run([sys.executable, "-B", script, "--buyer", "buyer-a", self.config], env=env,
                             input=b'{"version":1,"op":"offer"}', capture_output=True, timeout=10, check=False)
        self.assertEqual(json.loads(run.stdout)["op"], "offer")


if __name__ == "__main__":
    unittest.main()
