import copy
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import market_offers as m

NOW = 1_700_000_000
H = "a" * 64
BUYER, PROJECT, BUILDER, SUPPLIER = "0.0.5001", "0.0.6001", "0.0.7001", "0.0.8001"
POLICY = {"policy": "acer-qwen-quote-v1", "model": "nogra-local", "max_prompt_bytes": 128,
          "max_output_tokens": 32, "min_delivery_window_secs": 60, "max_delivery_window_secs": 120,
          "estimated_seconds": 12, "estimated_cost_atomic": "12500", "quote_amount_atomic": "15000"}


def offer(model="qwen-a", worker="w1", kind="inference", source="measured", prov="local", slots=1, **kw):
    o = {"offer_id": f"{model}-{worker}", "kind": kind, "provenance": prov,
         "route": {"model": model, "worker": worker}, "asset": "0.0.0", "price_atomic": "15000",
         "base_cost_atomic": "12500", "valid_until_unix_s": NOW + 600,
         "capacity": {"slots_free": slots, "cpu_millis": 2000, "ram_mib": 4096, "max_seconds": 120},
         "evidence": {"source": source, "observed_unix_s": NOW - 5, "sha256": H}, "supplier_ready": True}
    o.update(kw)
    return o


def request(model="qwen-a", worker="w1", **kw):
    r = {"order_id": "ord-1", "buyer": BUYER, "model": model, "worker": worker,
         "max_amount_atomic": "20000", "deadline_unix_s": NOW + 300, "seconds": 30,
         "cpu_millis": 1000, "ram_mib": 1024, "buyer_ready": True}
    r.update(kw)
    return r


def receipt(kind, payer, recipient, amount, tx, order="ord-1"):
    return {"kind": kind, "status": "confirmed", "network": "hedera:mainnet", "asset": "0.0.0",
            "order_id": order, "transaction_id": tx, "payer": payer, "recipient": recipient,
            "amount_atomic": amount, "consensus_timestamp": "1700000001.000000001",
            "ref": "https://mainnet.mirrornode.hedera.com/api/v1/transactions/" + tx}


def evidence(adm):
    q = adm["quote"]
    return dict(
        revenue=receipt("buyer_payment", BUYER, PROJECT, "15000", "0.0.5001@1700000001.000000001"),
        inputs=[receipt("input_payment", PROJECT, SUPPLIER, "9000", "0.0.6001@1700000002.000000001")],
        counterparty={"order_id": "ord-1", "account": BUYER, "sha256": H},
        deliverable={"order_id": "ord-1", "offer_sha256": q["offer_sha256"], "sha256": "b" * 64},
        project_wallets=[PROJECT], builder_accounts=[BUILDER])


class OfferTests(unittest.TestCase):
    def test_two_measured_models_route_independently(self):
        cat = m.catalog([offer("qwen-a", "w1"), offer("llama-b", "w2")], NOW)
        self.assertEqual([(e["model"], e["worker"]) for e in cat["offers"]],
                         [("llama-b", "w2"), ("qwen-a", "w1")])
        self.assertEqual(cat, m.catalog([offer("llama-b", "w2"), offer("qwen-a", "w1")], NOW))
        a = m.admit(offer("qwen-a", "w1"), request("qwen-a", "w1"), NOW)
        b = m.admit(offer("llama-b", "w2"), request("llama-b", "w2"), NOW)
        self.assertEqual((a["state"], b["state"]), ("quoted", "quoted"))
        self.assertNotEqual(a["binding_sha256"], b["binding_sha256"])
        self.assertEqual(m.admit(offer("qwen-a", "w1"), request("llama-b", "w2"), NOW)["state"], "route_mismatch")

    def test_external_advertised_only_rejected(self):
        with self.assertRaisesRegex(ValueError, "advertised"):
            m.validate_offer(offer(source="advertised", prov="external"))
        with self.assertRaises(ValueError):
            m.validate_offer(offer(source="measured", prov="external"))
        self.assertEqual(m.catalog([offer(source="advertised", prov="external")], NOW)["offers"], [])
        ext = m.validate_offer(offer(source="supplier", prov="external"))
        self.assertEqual(ext["provenance"], "external")

    def test_legacy_terms_preserved(self):
        o = m.legacy_inference_offer(POLICY, {"model": "nogra-local", "worker": "acer"},
                                     {"source": "measured", "observed_unix_s": NOW, "sha256": H}, NOW + 60,
                                     {"slots_free": 1, "cpu_millis": 0, "ram_mib": 0, "max_seconds": 120})
        self.assertEqual(o["terms"], POLICY)
        self.assertEqual((o["price_atomic"], o["base_cost_atomic"]), ("15000", "12500"))
        bad = dict(POLICY, extra=1)
        with self.assertRaises(ValueError):
            m.legacy_inference_offer(bad, {"model": "nogra-local", "worker": "acer"}, {}, NOW, {})

    def test_caps_and_gates(self):
        self.assertEqual(m.admit(offer(), request(max_amount_atomic="100"), NOW)["state"], "price_cap_exceeded")
        self.assertEqual(m.admit(offer(), request(buyer_ready=False), NOW)["state"], "buyer_not_ready")
        self.assertEqual(m.admit(offer(supplier_ready=False), request(), NOW)["state"], "supplier_not_ready")
        self.assertEqual(m.admit(offer(), request(deadline_unix_s=NOW + 9999), NOW)["state"], "expired")
        with self.assertRaises(ValueError):
            m.validate_offer(offer(asset="0.0.123"))

    def test_cpu_ram_compute_signal_and_exhaustion(self):
        with self.assertRaisesRegex(ValueError, "CPU and RAM"):
            m.validate_offer(offer(kind="compute", capacity={"slots_free": 1, "cpu_millis": 0,
                                                             "ram_mib": 0, "max_seconds": 60}))
        c = offer("none", "cpu-1", kind="compute")
        self.assertEqual(m.catalog([c], NOW)["offers"][0]["ram_mib"], 4096)
        self.assertEqual(m.admit(c, request("none", "cpu-1", ram_mib=8192), NOW)["state"], "capacity_exhausted")
        self.assertEqual(m.admit(offer(slots=0), request(), NOW)["state"], "capacity_exhausted")
        self.assertEqual(m.catalog([offer(slots=0)], NOW)["offers"], [])

    def test_expired_evidence_is_excluded_before_the_offer_deadline(self):
        stale = offer(evidence={"source": "measured", "observed_unix_s": NOW - 301, "sha256": H})
        self.assertEqual(m.catalog([stale, offer()], NOW)["offers"][0]["offer_sha256"],
                         m.validate_offer(offer())["offer_sha256"])
        self.assertEqual(m.admit(stale, request(), NOW)["state"], "expired")

    def test_cli_catalog_and_admission_are_staging_only(self):
        with TemporaryDirectory() as path:
            root = Path(path)
            catalog_path = root / "offers.json"
            offer_path = root / "offer.json"
            request_path = root / "request.json"
            for file, value in ((catalog_path, [offer()]), (offer_path, offer()), (request_path, request())):
                file.write_text(json.dumps(value))
            for cmd in (["catalog", str(catalog_path)], ["admit", str(offer_path), str(request_path)]):
                out = StringIO()
                with redirect_stdout(out):
                    self.assertEqual(m.main(["--as-of", str(NOW), *cmd]), 0)
                self.assertEqual(json.loads(out.getvalue())["scope"], "local_staging")


class EconomicsTests(unittest.TestCase):
    def setUp(self):
        self.adm = m.admit(offer(), request(), NOW)

    def test_consistent_metadata_cannot_claim_verified_mainnet_payments(self):
        r = m.economics_report(self.adm, **evidence(self.adm))
        self.assertEqual(r["label"], "metadata_consistent")
        self.assertFalse(r["hedera_most_profitable_agent_ready"])
        self.assertIn("trusted_consensus_receipts", r["missing"])
        self.assertEqual(r["ledger"]["base_cost_atomic"], "12500")
        self.assertEqual(r["ledger"]["reported_cost_atomic"], "9000")
        self.assertIsNone(r["ledger"]["actual_cost_atomic"])
        self.assertIsNone(r["ledger"]["margin_atomic"])
        self.assertNotIn(BUYER, str(r))
        self.assertNotIn(SUPPLIER, str(r))

    def test_quote_without_payment_is_not_ready(self):
        ev = evidence(self.adm)
        ev["revenue"] = None
        r = m.economics_report(self.adm, **ev)
        self.assertEqual(r["label"], "quote_only")
        self.assertIsNone(r["ledger"]["margin_atomic"])

    def test_replay_rejected(self):
        ev = evidence(self.adm)
        r = m.economics_report(self.adm, seen_transactions=[ev["revenue"]["transaction_id"]], **ev)
        self.assertIn("replayed_transaction", r["problems"])
        self.assertEqual(r["label"], "unverified")
        ev = evidence(self.adm)
        ev["inputs"][0]["transaction_id"] = ev["revenue"]["transaction_id"]
        self.assertIn("replayed_transaction", m.economics_report(self.adm, **ev)["problems"])

    def test_buyer_mismatch_and_builder_payment(self):
        ev = evidence(self.adm)
        ev["revenue"]["payer"] = "0.0.5999"
        r = m.economics_report(self.adm, **ev)
        self.assertIn("buyer_mismatch", r["problems"])
        adm = m.admit(offer(), request(buyer=BUILDER), NOW)
        ev = evidence(adm)
        ev["revenue"]["payer"] = BUILDER
        ev["counterparty"]["account"] = BUILDER
        r = m.economics_report(adm, **ev)
        self.assertIn("buyer_is_builder", r["problems"])
        self.assertFalse(r["hedera_most_profitable_agent_ready"])

    def test_unpaid_or_foreign_input(self):
        ev = evidence(self.adm)
        ev["inputs"] = []
        self.assertIn("no_paid_input", m.economics_report(self.adm, **ev)["problems"])
        ev = evidence(self.adm)
        ev["inputs"][0]["status"] = "pending"
        self.assertIn("input_unverified", m.economics_report(self.adm, **ev)["problems"])
        ev = evidence(self.adm)
        ev["inputs"][0]["order_id"] = "other"
        self.assertIn("input_order_mismatch", m.economics_report(self.adm, **ev)["problems"])

    def test_order_delivery_and_binding(self):
        ev = evidence(self.adm)
        ev["deliverable"]["order_id"] = "ord-2"
        self.assertIn("delivery_unproved", m.economics_report(self.adm, **ev)["problems"])
        ev = evidence(self.adm)
        ev["revenue"]["amount_atomic"] = "14999"
        self.assertIn("amount_mismatch", m.economics_report(self.adm, **ev)["problems"])
        ev = evidence(self.adm)
        ev["revenue"]["recipient"] = SUPPLIER
        self.assertIn("receiver_not_project_wallet", m.economics_report(self.adm, **ev)["problems"])
        tampered = copy.deepcopy(self.adm)
        tampered["quote"]["amount_atomic"] = "1"
        self.assertEqual(m.economics_report(tampered, **evidence(self.adm))["label"], "invalid_admission")


if __name__ == "__main__":
    unittest.main()
