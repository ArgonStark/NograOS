"""Fixture-only tests of the existing private paid-result gate."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from delivery import SCHEMA, settled_receipt
from quote_http import read_buyer_result


ORDER = "fixture-order"
BUYER = "b" * 64
RECIPIENT = "0.0.10"
TX = "0.0.20@1700000000.000000001"


class PrivateResultEvidenceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "fixture.sqlite3"
        self.db = self.enterContext(closing(sqlite3.connect(self.path)))
        self.db.executescript("""
            CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT);
            CREATE TABLE result_readers(order_id TEXT PRIMARY KEY, token_digest TEXT);
            CREATE TABLE payment_orders(order_id TEXT PRIMARY KEY, quote TEXT);
            CREATE TABLE payment_attempts(order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE, status TEXT);
        """ + SCHEMA)
        self.request = json.dumps({"order_id": ORDER, "version": 1})
        self.quote = {"network": "hedera:mainnet", "asset": "0.0.0", "amount_atomic": "6600", "deadline_unix_s": 1}
        self.snapshot = json.dumps({"order_id": ORDER, "quote": self.quote,
                                    "status": "quoted", "guard": {"decision": "approved"}})
        self.challenge = {"x402Version": 2, "accepts": [
            {"scheme": "exact", "network": "hedera:mainnet", "asset": "0.0.0", "amount": "6600",
             "payTo": RECIPIENT, "extra": {"orderId": ORDER, "feePayer": "0.0.20"}}]}
        self.result = {"order_id": ORDER, "rows": []}
        with self.db:
            self.db.execute("INSERT INTO admissions VALUES (?,?,?)", (ORDER, self.request, self.snapshot))
            self.db.execute("INSERT INTO result_readers VALUES (?,?)", (ORDER, BUYER))
            self.db.execute("INSERT INTO payment_orders VALUES (?,?)", (ORDER, json.dumps(self.challenge)))
            self.db.execute("INSERT INTO payment_attempts VALUES (?,?,'settled')", (ORDER, TX))
            self.db.execute("INSERT INTO deliveries(order_id,state,queued_s,result_json) VALUES (?,'delivered',1,?)",
                            (ORDER, json.dumps(self.result)))
            receipt = settled_receipt(self.db, ORDER, self.quote, RECIPIENT)
            self.db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)", (ORDER, TX, json.dumps(receipt)))

    def read(self, buyer=BUYER):
        status, raw, service = read_buyer_result(self.path, ORDER, buyer)
        return status, json.loads(raw), service

    def test_exact_settlement_and_original_reader_allow_retry_after_quote_deadline(self):
        self.assertEqual(self.read(), (200, self.result, None))
        self.assertEqual(self.read(), (200, self.result, None))
        self.assertEqual(self.read("c" * 64), (404, {"error": "result_unavailable"}, None))

    def test_missing_pending_or_changed_settlement_hides_private_result(self):
        with self.db:
            self.db.execute("UPDATE payment_attempts SET status='pending_reconciliation'")
        self.assertEqual(self.read()[0], 404)
        with self.db:
            self.db.execute("UPDATE payment_attempts SET status='settled', transaction_id=?",
                            ("0.0.20@1700000000.000000002",))
        self.assertEqual(self.read()[0], 404)
        with self.db:
            self.db.execute("DELETE FROM payment_attempts")
        self.assertEqual(self.read()[0], 404)

    def test_provider_success_cannot_masquerade_as_required_mirror_receipt(self):
        with self.db:
            self.db.execute("""
                CREATE TABLE payment_mirror_receipts(order_id TEXT PRIMARY KEY, transaction_id TEXT,
                                                     provider_success INTEGER, consensus_timestamp TEXT)
            """)
            self.db.execute("INSERT INTO payment_mirror_receipts VALUES (?,?,1,NULL)", (ORDER, TX))
        self.assertEqual(self.read()[0], 404)
        with self.db:
            self.db.execute("UPDATE payment_mirror_receipts SET consensus_timestamp=?, transaction_id=?",
                            ("1700000001.000000001", "0.0.20@1700000000.000000002"))
        self.assertEqual(self.read()[0], 404)
        with self.db:
            self.db.execute("UPDATE payment_mirror_receipts SET transaction_id=?", (TX,))
        self.assertEqual(self.read()[0], 200)

    def test_receipt_placeholder_and_unjustified_challenge_cannot_supply_a_paid_link(self):
        with self.db:
            saved, = self.db.execute("SELECT receipt_json FROM paid_deliveries").fetchone()
            self.db.execute("UPDATE paid_deliveries SET receipt_json='{}'")
        self.assertEqual(self.read()[0], 404)
        with self.db:
            self.db.execute("UPDATE paid_deliveries SET receipt_json=?", (saved,))
            wrong = json.loads(json.dumps(self.challenge))
            wrong["accepts"][0]["extra"]["orderId"] = "other-fixture"
            self.db.execute("UPDATE payment_orders SET quote=?", (json.dumps(wrong),))
        self.assertEqual(self.read()[0], 404)

    def test_checkout_binding_rejects_previous_snapshot_or_changed_request_bytes(self):
        with self.db:
            self.db.execute("INSERT INTO checkout_bindings VALUES (?,?,?,?)", (
                ORDER, hashlib.sha256(self.request.encode()).hexdigest(),
                hashlib.sha256(self.snapshot.encode()).hexdigest(), "c" * 64))
        self.assertEqual(self.read()[0], 200)
        with self.db:
            self.db.execute("UPDATE admissions SET request_json=?", (self.request + " ",))
        self.assertEqual(self.read()[0], 404)
        with self.db:
            self.db.execute("UPDATE admissions SET request_json=?, snapshot_json=?",
                            (self.request, self.snapshot + " "))
        self.assertEqual(self.read()[0], 404)

    def test_an_unbound_request_for_another_order_cannot_receive_result(self):
        with self.db:
            self.db.execute("UPDATE admissions SET request_json=?", (json.dumps({"order_id": "other"}),))
        self.assertEqual(self.read()[0], 404)
