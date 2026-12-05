"""Integration with the Rust admission CLI and the x402 adapter, using an offline facilitator."""
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, contextmanager
from unittest.mock import patch

from delivery import SCHEMA, dispatch, enqueue
from serve import handler_for, ThreadingHTTPServer
from worker_channel import handler_for as worker_handler_for, work_once
import threading
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
MERCHANT = "0.0.1234"

# Generate pre-gate receipts with the standalone adapter and restore their original ledger rows.
# Replay exercises the operational database directly, with no present-day capacity requirement.
FACILITATOR_FIXTURE = """
import { DatabaseSync } from 'node:sqlite';
import { createPaymentEndpoint } from './packages/payments/adapter.ts';
const [file, orderId, amountAtomic, mode, transaction] = process.argv.slice(1);
const db = new DatabaseSync(mode === 'replay' ? file : ':memory:');
const resourceUrl = 'https://worker.example/jobs/' + orderId;
const quote = {orderId, amountAtomic, resourceUrl, asset:'0.0.0', recipient:'0.0.1234', feePayer:'0.0.5678'};
let settleCalls = 0;
const handle = createPaymentEndpoint(quote, {
  async verify() { return {transactionId: transaction, signedOrderId: orderId, buyerAccount: '0.0.91'}; },
  async settle() { settleCalls++; return {success: mode === 'settled', network:'hedera:mainnet', transaction}; },
}, db);
let challenge;
if (mode === 'replay') {
  challenge = JSON.parse(db.prepare('SELECT quote FROM payment_orders WHERE order_id=?').get(orderId).quote);
} else {
  const response = await handle(new Request(resourceUrl, {method:'POST'}));
  if (response.status !== 402) throw Error('Expected challenge');
  challenge = await response.json();
}
const {resource, accepts} = challenge;
const payment = {x402Version:2, resource, accepted:accepts[0], payload:{}};
const signature = Buffer.from(JSON.stringify(payment)).toString('base64');
const response = await handle(new Request(resourceUrl, {method:'POST', headers:{'PAYMENT-SIGNATURE':signature}}));
if (settleCalls !== (mode === 'replay' ? 0 : 1)) throw Error('Unexpected settle call count: ' + settleCalls);
if (mode !== 'replay') {
  const archive = new DatabaseSync(file);
  archive.exec('BEGIN IMMEDIATE');
  for (const table of ['payment_orders', 'payment_attempts']) {
    const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table).sql;
    archive.exec(ddl.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS '));
    const row = Object.values(db.prepare('SELECT * FROM ' + table + ' WHERE order_id=?').get(orderId));
    archive.prepare('INSERT INTO ' + table + ' VALUES (' + row.map(() => '?').join(',') + ')').run(...row);
  }
  archive.exec('COMMIT');
  archive.close();
}
console.log(JSON.stringify(await response.json()));
db.close();
"""


@contextmanager
def loopback_server(handler):
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


class PaidAdmissionFixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "orders.sqlite3"
        self.order = json.loads((ROOT / "contracts/examples/order.json").read_text())
        self.order["delivery_window_secs"] = 3600
        request = Path(tmp.name) / "request.json"
        request.write_text(json.dumps(self.order))
        result = subprocess.check_output(["cargo", "run", "--quiet", "--offline", "--locked", "-p",
                                          "nogra-intake", "--", self.file, request], cwd=ROOT)
        self.amount = json.loads(result)["quote"]["amount_atomic"]
        self.order_id = self.order["order_id"]
        self.db = sqlite3.connect(self.file)
        self.addCleanup(self.db.close)

    def pay(self, mode="settled", amount=None, *, order_id=None, transaction="0.0.5678@1700000000.000000001"):
        data = subprocess.check_output(["node", "--input-type=module", "-e", FACILITATOR_FIXTURE,
                                       self.file, order_id or self.order_id, amount or self.amount, mode, transaction], cwd=ROOT)
        return json.loads(data)


class SettledDispatchTests(PaidAdmissionFixture):
    def setUp(self):
        super().setUp()
        self.db.executescript(SCHEMA)

    def test_settled_delivery_is_idempotent_and_exposes_matching_receipt(self):
        receipt = self.pay()
        for _ in range(2):
            self.assertEqual(enqueue(self.db, self.order_id, MERCHANT), "queued")
        with patch("delivery.infer", return_value={"answer": None, "evidence": None}):
            self.assertEqual(dispatch(self.db, "local", "fixture", 8080)["status"], "delivered")
        with closing(sqlite3.connect(self.file)) as reopened:
            self.assertEqual(enqueue(reopened, self.order_id, MERCHANT), "delivered")
            self.assertEqual(reopened.execute("SELECT COUNT(*) FROM paid_deliveries").fetchone()[0], 1)
        with loopback_server(handler_for(self.file)) as port:
            with urlopen(f"http://127.0.0.1:{port}/api/orders/{self.order_id}/snapshot", timeout=5) as response:
                snapshot = json.load(response)
        self.assertEqual(snapshot["status"], "delivered")
        self.assertEqual(snapshot["receipt"], receipt)

    def test_paid_worker_recovers_after_first_checkpoint(self):
        def enqueue_settled():
            data = subprocess.check_output([sys.executable, ROOT / "runtime/delivery.py", self.file,
                                            "enqueue-settled", self.order_id, "--recipient", MERCHANT])
            return json.loads(data)

        receipt = self.pay()
        self.assertEqual(receipt["amount_atomic"], self.amount)
        self.assertEqual(receipt["order_id"], self.order_id)
        self.assertEqual(receipt["status"], "settled")
        self.assertEqual(enqueue_settled(), {"order_id": self.order_id, "status": "queued"})

        token = "localOfflineFixtureOnly123456789012345"
        first, second = self.order["documents"]
        expected = json.loads((ROOT / "contracts/examples/result.json").read_text())
        outputs = [{key: row[key] for key in ("answer", "evidence")} for row in expected["rows"]]

        with loopback_server(worker_handler_for(self.file, token)) as port:
            with patch("worker_channel.infer", return_value=outputs[0]) as model:
                self.assertEqual(work_once(port, token, "fixture", 0), "checkpointed")
            model.assert_called_once()
            self.assertEqual(model.call_args.args[1], first)

        rows = self.db.execute("SELECT position,row_json FROM delivery_rows WHERE order_id=?", (self.order_id,)).fetchall()
        self.assertEqual([(pos, json.loads(raw)) for pos, raw in rows], [(0, expected["rows"][0])])
        self.assertEqual(self.db.execute("SELECT state,result_json FROM deliveries WHERE order_id=?",
                                         (self.order_id,)).fetchone(), ("running", None))

        # A new queue server opens the same DB after the first checkpoint.
        with loopback_server(worker_handler_for(self.file, token)) as port:
            with patch("worker_channel.infer", return_value=outputs[1]) as model:
                self.assertEqual(work_once(port, token, "fixture", 0), "checkpointed")
                self.assertEqual(self.pay("replay"), receipt)
                self.assertEqual(enqueue_settled(), {"order_id": self.order_id, "status": "delivered"})
                self.assertEqual(work_once(port, token, "fixture", 0), "idle")
            model.assert_called_once()
            self.assertEqual(model.call_args.args[1], second)

        with loopback_server(handler_for(self.file)) as port:
            base = f"http://127.0.0.1:{port}/api/orders/{self.order_id}"
            with urlopen(base + "/snapshot", timeout=5) as response:
                snapshot = json.load(response)
            with urlopen(base + "/result", timeout=5) as response:
                self.assertEqual(json.load(response), expected)
        self.assertEqual(snapshot["status"], "delivered")
        self.assertEqual(snapshot["worker"], "private-worker")
        self.assertEqual(snapshot["quote"]["amount_atomic"], self.amount)
        self.assertEqual(snapshot["receipt"], receipt)
        for table in ("payment_attempts", "paid_deliveries", "deliveries"):
            self.assertEqual(self.db.execute(f"SELECT order_id FROM {table}").fetchall(), [(self.order_id,)], table)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM delivery_rows").fetchone()[0], len(expected["rows"]))

    def test_pending_payment_does_not_enqueue(self):
        self.assertEqual(self.pay("pending")["status"], "pending_reconciliation")
        with self.assertRaisesRegex(ValueError, "confirmed payment"):
            enqueue(self.db, self.order_id, MERCHANT)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0], 0)

    def test_different_amount_cannot_buy_admission(self):
        self.pay(amount="1")
        with self.assertRaisesRegex(ValueError, "does not match"):
            enqueue(self.db, self.order_id, MERCHANT)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM paid_deliveries").fetchone()[0], 0)

    def test_wrong_recipient_and_demo_job_cannot_claim_settlement(self):
        self.pay()
        with self.assertRaisesRegex(ValueError, "does not match"):
            enqueue(self.db, self.order_id, "0.0.999")
        enqueue(self.db, self.order_id)
        with self.assertRaisesRegex(ValueError, "different payment terms"):
            enqueue(self.db, self.order_id, MERCHANT)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM paid_deliveries").fetchone()[0], 0)

class SettlementRecoveryTests(PaidAdmissionFixture):
    @classmethod
    def setUpClass(cls):
        metadata = subprocess.check_output(["cargo", "metadata", "--offline", "--locked", "--no-deps",
                                            "--format-version", "1"], cwd=ROOT)
        cls.intake_bin = Path(json.loads(metadata)["target_directory"]) / "debug/nogra-intake"

    def recover(self, status=0):
        proc = subprocess.run([sys.executable, ROOT / "runtime/delivery.py", self.file, "recover-settled",
                               "--recipient", MERCHANT, "--intake-bin", self.intake_bin], capture_output=True, text=True)
        self.assertEqual(proc.returncode, status, proc.stderr)
        return json.loads(proc.stdout)

    def test_crash_after_settlement_recovers_one_delivery(self):
        receipt = self.pay()  # The adapter process exits here, before any delivery schema or enqueue.
        self.assertIsNone(self.db.execute("SELECT 1 FROM sqlite_master WHERE name='deliveries'").fetchone())
        self.assertEqual(self.recover(), {"queued": [self.order_id], "needs_review": [], "missing_tables": []})
        empty = {"queued": [], "needs_review": [], "missing_tables": []}
        self.assertEqual(self.recover(), empty)
        with patch("delivery.infer", return_value={"answer": None, "evidence": None}) as model:
            self.assertEqual(dispatch(self.db, "local", "fixture", 0)["status"], "delivered")
            self.assertEqual(self.recover(), empty)
            self.assertEqual(dispatch(self.db, "local", "fixture", 0)["status"], "idle")
            self.assertEqual(model.call_count, len(self.order["documents"]))
        self.assertEqual(self.pay("replay"), receipt)
        [(order, tx, raw)] = self.db.execute("SELECT * FROM paid_deliveries").fetchall()
        self.assertEqual((order, tx, json.loads(raw)), (self.order_id, receipt["transaction_id"], receipt))
        self.assertEqual(self.db.execute("SELECT order_id,state FROM deliveries").fetchall(), [(order, "delivered")])

    def test_problem_orders_do_not_block_the_next_settlement(self):
        self.pay()
        self.db.executescript(SCHEMA)
        source, = self.db.execute("SELECT snapshot_json FROM admissions").fetchone()
        challenge, = self.db.execute("SELECT quote FROM payment_orders").fetchone()
        with self.db:
            for index, name in enumerate(("a-invalid", "b-expired", "c-terms", "d-demo", "e-pending", "f-unpaid"), 1):
                snapshot = dict(json.loads(source), order_id=name)
                if name == "b-expired":
                    snapshot["quote"]["deadline_unix_s"] = 0
                self.db.execute("INSERT INTO admissions VALUES (?,?,?)", (
                    name, json.dumps(dict(self.order, order_id=name)), "{" if name == "a-invalid" else json.dumps(snapshot)))
                if name == "f-unpaid":
                    continue
                quote = json.loads(challenge)
                quote["accepts"][0]["extra"]["orderId"] = name
                if name == "c-terms":
                    quote["accepts"][0]["amount"] = "1"
                self.db.execute("INSERT INTO payment_orders VALUES (?,?)", (name, json.dumps(quote)))
                status = "pending_reconciliation" if name == "e-pending" else "settled"
                self.db.execute("INSERT INTO payment_attempts VALUES (?,?,?,?)",
                                (name, "fixture", f"0.0.5678@1700000001.{index:09}", status))
        enqueue(self.db, "d-demo")
        demo = self.db.execute("SELECT * FROM deliveries WHERE order_id='d-demo'").fetchone()
        attempts = self.db.execute("SELECT * FROM payment_attempts ORDER BY order_id").fetchall()
        report = self.recover(status=2)
        self.assertEqual(report["queued"], [self.order_id])
        self.assertEqual([(r["order_id"], r["reason"]) for r in report["needs_review"]],
                         [("a-invalid", "invalid"), ("b-expired", "expired"), ("c-terms", "conflict"), ("d-demo", "conflict")])
        self.assertEqual(self.recover(status=2), dict(report, queued=[]))
        self.assertEqual(self.db.execute("SELECT * FROM deliveries WHERE order_id='d-demo'").fetchone(), demo)
        self.assertEqual(self.db.execute("SELECT order_id FROM paid_deliveries").fetchall(), [(self.order_id,)])
        self.assertEqual(self.db.execute("SELECT order_id FROM deliveries ORDER BY order_id").fetchall(),
                         [("d-demo",), (self.order_id,)])
        self.assertEqual(self.db.execute("SELECT * FROM payment_attempts ORDER BY order_id").fetchall(), attempts)

    def test_non_executable_stored_request_skips_only_that_order(self):
        self.pay()
        healthy = dict(self.order, order_id="z-healthy")
        snapshot = json.loads(subprocess.check_output(
            ["cargo", "run", "--quiet", "--offline", "--locked", "-p", "nogra-intake", "--", "--stdin", self.file],
            input=json.dumps(healthy).encode(), cwd=ROOT))
        self.pay(amount=snapshot["quote"]["amount_atomic"], order_id=healthy["order_id"],
                 transaction="0.0.5678@1700000000.000000002")
        damaged = dict(self.order)
        del damaged["documents"]
        with self.db:
            self.db.execute("UPDATE admissions SET request_json=? WHERE order_id=?",
                            (json.dumps(damaged), self.order_id))
        self.assertEqual(self.recover(status=2), {"queued": [healthy["order_id"]], "missing_tables": [],
                                                 "needs_review": [{"order_id": self.order_id, "reason": "invalid"}]})
        with patch("delivery.infer", return_value={"answer": None, "evidence": None}):
            self.assertEqual(dispatch(self.db, "local", "fixture", 0)["order_id"], healthy["order_id"])
        self.assertEqual(self.db.execute("SELECT order_id,state FROM deliveries").fetchall(),
                         [(healthy["order_id"], "delivered")])

    def test_same_transaction_with_altered_stored_receipt_is_reported_without_repair(self):
        receipt = self.pay()
        self.assertEqual(self.recover()["queued"], [self.order_id])
        with patch("delivery.infer", return_value={"answer": None, "evidence": None}):
            self.assertEqual(dispatch(self.db, "local", "fixture", 0)["status"], "delivered")
        damaged = json.dumps(dict(receipt, amount_atomic="1"))
        with self.db:
            self.db.execute("UPDATE paid_deliveries SET receipt_json=? WHERE order_id=?", (damaged, self.order_id))
        before = self.db.execute("SELECT * FROM deliveries").fetchall()
        self.assertEqual(self.recover(status=2), {"queued": [], "missing_tables": [],
                                                 "needs_review": [{"order_id": self.order_id, "reason": "conflict"}]})
        self.assertEqual(self.db.execute("SELECT transaction_id,receipt_json FROM paid_deliveries").fetchall(),
                         [(receipt["transaction_id"], damaged)])
        self.assertEqual(self.db.execute("SELECT * FROM deliveries").fetchall(), before)

    def test_transaction_already_linked_elsewhere_rolls_back_the_new_delivery(self):
        receipt = self.pay()
        self.db.executescript(SCHEMA)
        with self.db:
            self.db.execute("INSERT INTO deliveries(order_id,state,queued_s) VALUES ('prior','delivered',1)")
            self.db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)",
                            ("prior", receipt["transaction_id"], json.dumps(dict(receipt, order_id="prior"))))
        self.assertEqual(self.recover(status=2), {"queued": [], "missing_tables": [],
                                                 "needs_review": [{"order_id": self.order_id, "reason": "conflict"}]})
        self.assertEqual(self.db.execute("SELECT order_id,state FROM deliveries").fetchall(), [("prior", "delivered")])

    def test_legacy_admissions_database_reports_missing_payment_schema(self):
        schema = self.db.execute("SELECT name,sql FROM sqlite_master").fetchall()
        self.assertEqual(self.recover(status=2), {"queued": [], "needs_review": [],
                                                  "missing_tables": ["payment_attempts", "payment_orders"]})
        self.assertEqual(self.db.execute("SELECT name,sql FROM sqlite_master").fetchall(), schema)
