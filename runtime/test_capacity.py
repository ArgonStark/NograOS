"""Exercise the worker CLI and runtime payment handler against one durable SQLite file."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest

from delivery import enqueue

ROOT = Path(__file__).resolve().parents[1]
REQUEST = """
import { DatabaseSync } from 'node:sqlite';
import { createReservedPaymentEndpoint } from './runtime/reserved-payment.ts';
const [file, orderId, action, advance] = process.argv.slice(1);
if (Number(advance)) {
  const simulatedNow = Date.now() + Number(advance) * 1000;
  Date.now = () => simulatedNow;
}
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout=5000');
const url = 'https://local.invalid/' + orderId;
let verifies = 0, settles = 0;
const handle = createReservedPaymentEndpoint({orderId,resourceUrl:url,recipient:'0.0.10',feePayer:'0.0.20'}, {
  async verify() {
    verifies++;
    if (action === 'withdraw') db.exec('UPDATE worker_capacity SET available_until_s=0');
    return { signedOrderId: orderId, transactionId:'0.0.20@1700000000.000000001' };
  },
  async settle() {
    settles++;
    return { success:true, network:'hedera:mainnet', transaction:'0.0.20@1700000000.000000001' };
  },
}, db);
const headers = {};
if (action !== 'challenge') {
  const challenge = JSON.parse(db.prepare('SELECT quote FROM payment_orders WHERE order_id=?').get(orderId).quote);
  const payment = {x402Version:2,resource:challenge.resource,accepted:challenge.accepts[0],payload:{}};
  headers['PAYMENT-SIGNATURE'] = Buffer.from(JSON.stringify(payment)).toString('base64');
}
const result = await handle(new Request(url, {method:'POST', headers}));
console.log(JSON.stringify([result.status,result.headers.has('PAYMENT-REQUIRED'),verifies,settles]));
db.close();
"""


class CapacityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "orders.db"
        self.now = int(time.time())
        self.db = sqlite3.connect(self.file)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, snapshot_json TEXT)")
        for order in ["a", "b"]:
            self.admit(order, self.now + 180)

    def admit(self, order, deadline, decision="approved"):
        snap = {"order_id": order, "status": "quoted", "guard": {"decision": decision},
                "quote": {"asset": "0.0.0", "network": "hedera:mainnet", "amount_atomic": "1234",
                          "deadline_unix_s": deadline, "estimated_seconds": 10}}
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO admissions VALUES (?,?)", (order, json.dumps(snap)))

    def offer(self, seconds=250):
        subprocess.run(["python3", "runtime/delivery.py", self.file, "offer-capacity", "--seconds", str(seconds)],
                       cwd=ROOT, check=True, capture_output=True)

    def request(self, order, action="challenge", advance=0):
        output = subprocess.check_output(["node", "--disable-warning=ExperimentalWarning", "--input-type=module",
                                         "-e", REQUEST, self.file, order, action, str(advance)], cwd=ROOT)
        return json.loads(output)

    def test_cli_challenges_real_intake_and_preserves_deadline(self):
        path = self.file.with_name("intake.db")
        sample = json.loads((ROOT / "contracts/examples/order.json").read_text())
        sample["delivery_window_secs"] = 120
        order_file = path.with_suffix(".json")
        order_file.write_text(json.dumps(sample))
        stored = subprocess.check_output(["cargo", "run", "--quiet", "--offline", "--locked", "-p",
                                          "nogra-intake", "--", path, order_file], cwd=ROOT)
        args = ["node", "runtime/reserved-payment.ts", path, sample["order_id"],
                "https://local.invalid/job", "0.0.10", "0.0.20"]
        denied = subprocess.run(args, cwd=ROOT, capture_output=True)
        self.assertEqual((denied.returncode, denied.stdout), (1, b""))
        subprocess.run(["python3", "runtime/delivery.py", path, "offer-capacity", "--seconds", "200"],
                       cwd=ROOT, capture_output=True, check=True)
        challenge = json.loads(subprocess.check_output(args, cwd=ROOT))
        self.assertEqual(challenge["accepts"][0]["amount"], json.loads(stored)["quote"]["amount_atomic"])
        self.assertEqual(challenge["accepts"][0]["extra"]["orderId"], sample["order_id"])
        self.assertEqual(json.loads(subprocess.check_output(args, cwd=ROOT)), challenge)

    def test_denies_missing_offer_unfit_quote_and_occupied_delivery(self):
        self.assertEqual(self.request("a"), [503, False, 0, 0])
        self.offer(20)
        self.assertEqual(self.request("a"), [409, False, 0, 0])
        self.offer()
        for order, deadline, decision in [("expired", self.now - 1, "approved"),
                                          ("late", self.now + 4, "approved"),
                                          ("denied", self.now + 180, "denied")]:
            self.admit(order, deadline, decision)
            self.assertEqual(self.request(order), [409, False, 0, 0])
        self.assertEqual(self.request("missing"), [404, False, 0, 0])
        enqueue(self.db, "a")
        self.assertEqual(self.request("b"), [409, False, 0, 0])
        self.assertIsNone(self.db.execute("SELECT name FROM sqlite_schema WHERE name='payment_orders'").fetchone())

    def test_concurrent_challenges_share_one_slot_and_paid_enqueue_releases_it(self):
        self.offer()
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(self.request, ["a", "b"]))
        self.assertEqual(sorted(row[0] for row in outcomes), [402, 409])
        i = next(i for i, row in enumerate(outcomes) if row[0] == 402)
        winner, loser = ("a", "b") if i == 0 else ("b", "a")
        self.assertEqual(self.request(winner), [402, True, 0, 0])
        self.assertEqual(self.db.execute("SELECT reserved_order,reserved_until_s FROM worker_capacity").fetchone(),
                         (winner, self.now + 180))
        for order in (winner, loser):
            with self.assertRaisesRegex(ValueError, "reserved"):
                enqueue(self.db, order)
        self.assertEqual(self.request(winner, "pay"), [200, False, 1, 1])
        self.assertEqual(enqueue(self.db, winner, "0.0.10"), "queued")
        self.assertEqual(self.request(loser), [409, False, 0, 0])
        with self.db:
            self.db.execute("UPDATE deliveries SET state='delivered' WHERE order_id=?", (winner,))
        self.assertEqual(self.request(loser), [402, True, 0, 0])
        self.assertEqual(self.request(winner, "pay"), [200, False, 0, 0])

    def test_expired_slot_reused_and_capacity_rechecked_after_verification(self):
        self.offer()
        self.admit("a", self.now + 30)
        self.assertEqual(self.request("a")[0], 402)
        self.assertEqual(self.request("a", "pay", advance=31), [409, False, 0, 0])
        self.assertEqual(self.request("b", advance=31)[0], 402)
        self.assertEqual(self.request("a", "pay", advance=31), [409, False, 0, 0])
        self.assertEqual(self.request("b", "withdraw", advance=31), [409, False, 1, 0])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone()[0], 0)
