from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
PAYMENTS = ROOT / "packages/payments"
PRIVATE = "fixture-private-economics-"
DIGEST = "ab" * 32


class QuoteEconomicsExportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        build = subprocess.check_output(
            ["cargo", "build", "--offline", "--locked", "-p", "nogra-intake", "--message-format=json"],
            cwd=ROOT, timeout=60,
        )
        cls.intake, = [row["executable"] for row in map(json.loads, build.splitlines()) if row.get("executable")]

    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.db = Path(work.name) / "intake orders.sqlite3"

    def admit(self, *, inference=False, **changes):
        example = "text-inference-quote.json" if inference else "order.json"
        order = json.loads((ROOT / "contracts/examples" / example).read_text(encoding="utf-8"))
        if inference:
            order["prompt"] = PRIVATE + "prompt"
        else:
            order["question"] = PRIVATE + "question"
            order["documents"][0]["text"] = PRIVATE + "document"
        order.update(changes)
        flag = "--stdin-text-inference-with-result" if inference else "--stdin-with-result"
        output = subprocess.check_output([self.intake, flag, self.db, DIGEST if inference else "cd" * 32],
                                         input=json.dumps(order).encode(), cwd=ROOT, timeout=5)
        return order, json.loads(output)

    def node(self, script, *args):
        return subprocess.run(["node", PAYMENTS / script, *args], cwd=ROOT, capture_output=True, text=True,
                              env={**os.environ, "NODE_NO_WARNINGS": "1"}, timeout=5)

    def export(self, order_id, path=None):
        return self.node("quote-economics-export.ts", path or self.db, order_id)

    def preview(self, export):
        path = self.db.with_suffix(".json")
        path.write_text(export, encoding="utf-8")
        return self.node("contribution-quote-preview.ts", path, PAYMENTS / "fixtures/contribution-quote-costs.json")

    def test_real_v1_and_v2_admissions_export_only_economics_and_feed_preview(self):
        admissions = (self.admit(), self.admit(inference=True))
        with closing(sqlite3.connect(self.db)) as db, db:
            for order, original in admissions:
                # The export must preserve only the original economic step and quote facts.
                stored = {**original, "receipt": {"transaction_id": PRIVATE + "receipt"},
                          "worker": {"result": PRIVATE + "result"},
                          "steps": [*original["steps"], {"status": "delivered", "text": PRIVATE + "later-step"}]}
                db.execute("UPDATE admissions SET snapshot_json=? WHERE order_id=?",
                           (json.dumps(stored), order["order_id"]))
        before = self.db.read_bytes()

        for (order, original), (price, contribution, decision, action) in zip(admissions, (
            ("6600", "1100", "meets_minimum", "accept"), ("5400", "-100", "below_minimum", "reprice"),
        )):
            with self.subTest(version=order["version"]):
                run = self.export(order["order_id"])
                self.assertEqual((run.returncode, run.stderr), (0, ""))
                exported = json.loads(run.stdout)
                request_fields = {"order_id", "version", "network", "asset", "max_amount_atomic", "delivery_window_secs"}
                snapshot_fields = {"order_id", "mission_id", "status", "guard", "quote", "steps"}
                if order["version"] == 2:
                    typed = {"service_id", "model", "max_output_tokens"}
                    request_fields.update(typed)
                    snapshot_fields.update(typed | {"version"})
                self.assertEqual(exported, {
                    "order_id": order["order_id"],
                    "request": {key: order[key] for key in request_fields},
                    "snapshot": {key: original[key] for key in snapshot_fields},
                })
                result = self.preview(run.stdout)
                self.assertEqual((result.returncode, result.stderr), (0, ""))
                preview = json.loads(result.stdout)
                self.assertEqual(preview["order_id"], order["order_id"])
                self.assertEqual(preview["max_amount_atomic"], order["max_amount_atomic"])
                self.assertEqual(preview["deadline_unix_s"], original["quote"]["deadline_unix_s"])
                self.assertEqual((preview["proposed_amount_atomic"], preview["estimated_contribution_atomic"],
                                  preview["decision"]), (price, contribution, decision))
                self.assertEqual(preview["pricing_guidance"]["action"], action)
                self.assertEqual(preview["pricing_guidance"]["minimum_price_atomic"], "6471")
                for private in (PRIVATE, DIGEST, "cd" * 32, '"prompt"', '"question"', '"documents"', '"receipt"'):
                    self.assertNotIn(private, run.stdout + run.stderr + result.stdout + result.stderr)
        self.assertEqual(self.db.read_bytes(), before)

    def test_exports_the_actual_denied_guard_and_preview_refuses_it(self):
        for changes, reason in (({"max_amount_atomic": "1000"}, "over_budget"),
                                ({"delivery_window_secs": 1}, "deadline_too_short")):
            with self.subTest(reason=reason):
                # These orders do not need a reader binding for the quote export.
                order = json.loads((ROOT / "contracts/examples/order.json").read_text(encoding="utf-8"))
                order.update(order_id=reason, **changes)
                original = json.loads(subprocess.check_output([self.intake, "--stdin", self.db],
                                                              input=json.dumps(order).encode(), cwd=ROOT, timeout=5))
                run = self.export(reason)
                self.assertEqual(run.returncode, 0, run.stderr)
                snapshot = json.loads(run.stdout)["snapshot"]
                self.assertEqual(snapshot["status"], "rejected")
                self.assertEqual(snapshot["guard"], {"decision": "denied", "reason": reason})
                self.assertEqual(snapshot["quote"], original["quote"])
                preview = self.preview(run.stdout)
                self.assertEqual((preview.returncode, preview.stdout), (2, ""))
                self.assertIn("not approved by Guard", preview.stderr)

    def test_missing_database_and_order_create_no_output(self):
        missing_db = self.export("unknown")
        self.assertEqual((missing_db.returncode, missing_db.stdout), (2, ""))
        self.assertFalse(self.db.exists())
        self.admit()
        missing_order = self.export("unknown")
        self.assertEqual((missing_order.returncode, missing_order.stdout), (2, ""))
        self.assertIn("No saved admission", missing_order.stderr)

    def test_rejects_mismatched_facts_without_echoing_private_input(self):
        order, snapshot = self.admit(inference=True)
        for request, found in (
            ({**order, "order_id": "some-other-order"}, snapshot),
            ({**order, "max_output_tokens": 33}, snapshot),
            ({**order, "max_amount_atomic": "1000"}, snapshot),
            (order, {**snapshot, "model": PRIVATE + "model"}),
        ):
            with closing(sqlite3.connect(self.db)) as db, db:
                db.execute("UPDATE admissions SET request_json=?, snapshot_json=? WHERE order_id=?",
                           (json.dumps(request), json.dumps(found), order["order_id"]))
            before = self.db.read_bytes()
            run = self.export(order["order_id"])
            self.assertEqual((run.returncode, run.stdout), (2, ""))
            self.assertNotIn(PRIVATE, run.stderr)
            self.assertEqual(self.db.read_bytes(), before)
