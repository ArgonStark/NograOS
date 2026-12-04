import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


CLI = Path(__file__).with_name("realized-revenue.py")
PRICE = "9007199254740993"
TERMS = {"network": "hedera:mainnet", "asset": "0.0.0"}
PRIVATE = "private question or worker output"


class RevenueCLI(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.database = Path(work.name) / "orders #1?.sqlite"
        self.manifest = Path(work.name) / "evidence.json"
        self.db = sqlite3.connect(self.database)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT);
            CREATE TABLE deliveries(order_id TEXT PRIMARY KEY, state TEXT, result_json TEXT);
            CREATE TABLE paid_deliveries(order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE, receipt_json TEXT);
            CREATE TABLE payment_attempts(order_id TEXT PRIMARY KEY, fingerprint TEXT, transaction_id TEXT UNIQUE, status TEXT);
            CREATE TABLE payment_orders(order_id TEXT PRIMARY KEY, quote TEXT);
        """)
        self.sequence = 0

    def sale(self, name, state="delivered", status="settled", **override):
        self.sequence += 1
        tx = f"0.0.93@100.{self.sequence:09}"
        key = {"order_id": name, "transaction_id": tx}
        request = dict(TERMS, version=1, order_id=name, max_amount_atomic=PRICE,
                       question=PRIVATE, documents=[{"id": "item", "text": PRIVATE}])
        snapshot = dict(order_id=name, status="quoted", guard={"decision": "approved"},
                        quote=dict(TERMS, amount_atomic=PRICE, estimated_cost_atomic="999"))
        receipt = dict(TERMS, **key, status="settled", recipient="0.0.92", amount_atomic=PRICE)
        receipt.update(override)
        term = dict(TERMS, scheme="exact", payTo="0.0.92", amount=PRICE, extra={"orderId": name, "feePayer": "0.0.93"})
        result = dict(order_id=name, rows=[dict(id="item", answer=PRIVATE, evidence=PRIVATE)])
        self.db.execute("INSERT INTO admissions VALUES (?,?,?)", (name, json.dumps(request), json.dumps(snapshot)))
        self.db.execute("INSERT INTO deliveries VALUES (?,?,?)", (name, state, json.dumps(result)))
        self.db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)", (name, tx, json.dumps(receipt)))
        self.db.execute("INSERT INTO payment_attempts VALUES (?,?,?,?)", (name, PRIVATE, tx, status))
        self.db.execute("INSERT INTO payment_orders VALUES (?,?)", (name, json.dumps(dict(x402Version=2, accepts=[term]))))
        return key

    def run_report(self, records=None, success=True):
        self.db.commit()
        args = [sys.executable, "-B", str(CLI), str(self.database)]
        if records is not None:
            self.manifest.write_text(json.dumps({"version": 1, "sales": records}))
            args.extend(["--evidence", str(self.manifest)])
        before = hashlib.sha256(self.database.read_bytes()).digest()
        proc = subprocess.run(args, capture_output=True, text=True)
        self.assertEqual(hashlib.sha256(self.database.read_bytes()).digest(), before)
        self.assertNotIn(PRIVATE, proc.stdout + proc.stderr)
        if not success:
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(proc.stdout, "")
            return
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_external_only_exact_totals_partial_evidence_and_replay(self):
        first, second = self.sale("independent-a"), self.sale("independent-b")
        item = {"id": "allocation-1", "amount_atomic": str(int(PRICE) + 10), "ref": "worker/invoice-1"}
        costs = {"complete": True, "coverage_ref": "ledger/cost-a", "items": [item, item]}
        zero = {"complete": True, "coverage_ref": "ledger/refunds-a",
                "items": [{"id": "refund-a", "amount_atomic": "0", "ref": "refund-log/a"}]}
        a = dict(first, classification="independent", classification_ref="buyer/a", costs=costs, refunds=zero)
        b = dict(second, classification="independent", classification_ref="buyer/b",
                 refunds={"complete": True, "coverage_ref": "ledger/refunds-b", "items": []})
        fixture = dict(self.sale("fixture"), classification="fixture", classification_ref="test-run/1")
        internal = dict(self.sale("internal"), classification="internal", classification_ref="operator/1")
        self.sale("unknown")
        records = [a, a, b, fixture, internal]
        report = self.run_report(records)
        group = report["totals_by_classification"]["independent"]
        self.assertEqual(group["gross_atomic"], str(int(PRICE) * 2))
        self.assertEqual(group["sales"], 2)
        self.assertIsNone(group["net_profit_atomic"])
        self.assertEqual(group["costs_incomplete_orders"], 1)
        self.assertEqual(group["refunds_atomic"], "0")
        rows = {r["order_id"]: r for r in report["orders"]}
        self.assertEqual(rows["independent-a"]["net_profit_atomic"], "-10")
        self.assertEqual(rows["independent-a"]["costs"]["items"], [item])
        self.assertEqual(rows["independent-a"]["refunds"]["recorded_atomic"], "0")
        self.assertIsNone(rows["independent-b"]["costs"]["recorded_atomic"])
        self.assertEqual(rows["unknown"]["classification"], "unknown")
        for scope in ("unknown", "fixture", "internal"):
            self.assertEqual(report["totals_by_classification"][scope]["gross_atomic"], PRICE)
        b["costs"] = {"complete": True, "coverage_ref": "ledger/allocated-b", "items": []}
        b["refunds"]["items"] = [{"id": "refund-b", "amount_atomic": PRICE, "ref": "refund-log/b"}]
        complete = self.run_report(records)
        self.assertEqual(complete["totals_by_classification"]["independent"]["net_profit_atomic"], "-10")
        self.assertEqual(complete, self.run_report(records))

    def test_complete_zero_expenses_do_not_establish_independence(self):
        zero = {"complete": True, "coverage_ref": "ledger/zero", "items": []}
        records = []
        for scope in ("unknown", "fixture", "internal", "test"):
            row = dict(self.sale(scope), costs=zero, refunds=zero)
            if scope == "unknown":
                row["classification"] = "independent"  # missing the buyer evidence reference
            else:
                row.update(classification=scope, classification_ref="review/" + scope)
            records.append(row)
        report = self.run_report(records)
        for row in report["orders"]:
            scope = row["order_id"]
            self.assertEqual(row["classification"], scope)
            self.assertEqual(report["totals_by_classification"][scope]["sales"], 0)
            self.assertEqual(report["totals_by_classification"][scope]["matched_orders"], 1)
            self.assertEqual(row["costs"]["recorded_atomic"], "0")
            for figures in (row, report["totals_by_classification"][scope]):
                self.assertEqual(figures["gross_atomic"], PRICE)
                self.assertIsNone(figures["realized_gross_atomic"])
                self.assertIsNone(figures["net_profit_atomic"])
                self.assertIsNone(figures["net_revenue_atomic"])
        self.assertIsNone(report["totals_by_classification"]["independent"]["net_profit_atomic"])

    def test_independent_profit_preserves_each_sign(self):
        for margin in (1, 0, -1):
            with self.subTest(margin=margin):
                key = self.sale("margin-" + str(margin))
                ref = "ledger/" + key["order_id"]
                record = dict(key, classification="independent", classification_ref="buyer/" + key["order_id"],
                              costs={"complete": True, "coverage_ref": ref, "items": [
                                  {"id": key["order_id"], "ref": ref, "amount_atomic": str(int(PRICE) - margin)}]},
                              refunds={"complete": True, "coverage_ref": ref, "items": []})
                report = self.run_report([record])
                row = next(r for r in report["orders"] if r["order_id"] == key["order_id"])
                for figures in (row, report["totals_by_classification"]["independent"]):
                    self.assertEqual(figures["realized_gross_atomic"], PRICE)
                    self.assertEqual(figures["net_revenue_atomic"], PRICE)
                    self.assertEqual(figures["net_profit_atomic"], str(margin))

    def test_excludes_unmatched_and_uncompleted_orders(self):
        self.sale("wrong-amount", amount_atomic="1")
        self.sale("wrong-payee", recipient="0.0.94")
        self.sale("wrong-network", network="hedera:testnet")
        self.sale("wrong-asset", asset="0.0.5")
        self.sale("wrong-order", order_id="other")
        self.sale("wrong-tx", transaction_id="0.0.93@100.999999999")
        self.sale("bad-result")
        self.db.execute("UPDATE deliveries SET result_json='null' WHERE order_id='bad-result'")
        self.sale("wrong-link")
        self.db.execute("UPDATE paid_deliveries SET transaction_id='other' WHERE order_id='wrong-link'")
        self.sale("pending", status="pending_reconciliation")
        self.sale("queued", state="queued")
        self.sale("only-quoted")
        self.db.execute("DELETE FROM payment_attempts WHERE order_id='only-quoted'")
        self.assertEqual(self.run_report()["orders"], [])

    def test_evidence_attaches_to_both_ids_and_conflicting_replays_fail(self):
        key = self.sale("actual")
        other = dict(key, transaction_id="0.0.93@101.000000002", classification="independent", classification_ref="buyer/a")
        report = self.run_report([other])
        self.assertEqual(report["unused_evidence_records"], 1)
        self.assertEqual(report["orders"][0]["classification"], "unknown")
        self.assertEqual(self.run_report([dict(key, classification="independent")])["orders"][0]["classification"], "unknown")
        self.run_report([dict(key, classification="fixture", classification_ref="fixture/1"),
                         dict(key, classification="independent", classification_ref="buyer/a")], success=False)

    def test_missing_database_does_not_create_file(self):
        missing = self.database.with_name("missing.sqlite")
        proc = subprocess.run([sys.executable, "-B", str(CLI), str(missing)], capture_output=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
