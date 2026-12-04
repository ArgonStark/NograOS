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

# Run the actual payment handler on the same database used by intake and delivery.
FACILITATOR_FIXTURE = """
import { DatabaseSync } from 'node:sqlite';
import { createPaymentEndpoint } from './packages/payments/adapter.ts';
const [file, orderId, amountAtomic, mode] = process.argv.slice(1);
const db = new DatabaseSync(file);
const resourceUrl = 'https://worker.example/jobs/' + orderId;
const transaction = '0.0.5678@1700000000.000000001';
const quote = {orderId, amountAtomic, resourceUrl, asset:'0.0.0', recipient:'0.0.1234', feePayer:'0.0.5678'};
let settleCalls = 0;
const handle = createPaymentEndpoint(quote, {
  async verify() { return {transactionId: transaction, signedOrderId: orderId}; },
  async settle() { settleCalls++; return {success: mode === 'settled', network:'hedera:mainnet', transaction}; },
}, db);
const challenge = await handle(new Request(resourceUrl, {method:'POST'}));
if (challenge.status !== 402) throw Error('Expected challenge');
const {resource, accepts} = await challenge.json();
const payment = {x402Version:2, resource, accepted:accepts[0], payload:{}};
const signature = Buffer.from(JSON.stringify(payment)).toString('base64');
const response = await handle(new Request(resourceUrl, {method:'POST', headers:{'PAYMENT-SIGNATURE':signature}}));
if (settleCalls !== (mode === 'replay' ? 0 : 1)) throw Error('Unexpected settle call count: ' + settleCalls);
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


class SettledDispatchTests(unittest.TestCase):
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
        self.db.executescript(SCHEMA)

    def pay(self, mode="settled", amount=None):
        data = subprocess.check_output(["node", "--input-type=module", "-e", FACILITATOR_FIXTURE,
                                       self.file, self.order_id, amount or self.amount, mode], cwd=ROOT)
        return json.loads(data)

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
