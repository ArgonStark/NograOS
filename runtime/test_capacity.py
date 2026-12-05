"""Exercise the worker CLI and runtime payment handler against one durable SQLite file."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest

import context_channel
from worker_channel import handler_for, publish_capacity
from delivery import SCHEMA, PaymentConflict, enqueue

ROOT = Path(__file__).resolve().parents[1]
REQUEST = """
import { DatabaseSync } from 'node:sqlite';
import { createReservedPaymentEndpoint } from './runtime/reserved-payment.ts';
const [file, orderId, action, pin, recipient, feePayer, base] = process.argv.slice(1);
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout=5000');
const url = base + orderId;
let verifies = 0, settles = 0;
const route = {orderId,resourceUrl:url,recipient,feePayer,expectedProfileSha256:pin};
function delayReservationUpdate() {
  db.prepare("UPDATE context_checks SET fresh_until=unixepoch()+2 WHERE order_id=?").run(orderId);
  db.function('wait_past_expiry', expiry => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, expiry * 1000 - Date.now() + 50));
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER delay_reservation AFTER UPDATE ON worker_capacity BEGIN
    SELECT wait_past_expiry(fresh_until) FROM context_checks WHERE order_id=NEW.reserved_order;
  END`);
}
if (action === 'slowChallenge') delayReservationUpdate();
const facilitator = {
  async verify() {
    verifies++;
    const writer = new DatabaseSync(file);
    writer.exec('PRAGMA busy_timeout=1000');
    // A second writer can enter immediately while the facilitator is running.
    writer.exec('BEGIN IMMEDIATE');
    if (action === 'expireHeartbeat') writer.exec('UPDATE worker_offer_heartbeat SET fresh_until_s=unixepoch()');
    if (action === 'withdraw') writer.exec('UPDATE worker_capacity SET available_until_s=0');
    if (action === 'loseSlot') writer.exec("UPDATE worker_capacity SET reserved_order='b'");
    if (action === 'expire') writer.exec('UPDATE context_checks SET fresh_until=0');
    if (action === 'swap') writer.exec("UPDATE context_checks SET report=json_set(report,'$.profile_sha256',lower(hex(zeroblob(32))))");
    writer.exec('COMMIT');
    writer.close();
    if (action === 'slowClaim') delayReservationUpdate();
    return { signedOrderId: orderId, transactionId:'0.0.20@1700000000.000000001', buyerAccount: '0.0.91' };
  },
  async settle() {
    settles++;
    const observer = new DatabaseSync(file);
    // Let the competing request finish its write before observing the committed attempt.
    observer.exec('PRAGMA busy_timeout=5000');
    const claimed = observer.prepare('SELECT status FROM payment_attempts WHERE order_id=?').get(orderId);
    observer.close();
    if (claimed?.status !== 'pending_reconciliation') throw Error('attempt not committed');
    return { success:action !== 'pending', network:'hedera:mainnet', transaction:'0.0.20@1700000000.000000001' };
  },
};
const {createPaymentEndpoint} = await import('./packages/payments/adapter.ts');
const handle = action.startsWith('bare') ? createPaymentEndpoint({...route, amountAtomic:'1234',asset:'0.0.0'},facilitator,db)
  : createReservedPaymentEndpoint(route, facilitator, db);
const headers = {};
if (!['challenge','bareChallenge','slowChallenge'].includes(action)) {
  const challenge = JSON.parse(db.prepare('SELECT quote FROM payment_orders WHERE order_id=?').get(orderId).quote);
  const payment = {x402Version:2,resource:challenge.resource,accepted:challenge.accepts[0],payload:action === 'different' ? {different:true} : {}};
  headers['PAYMENT-SIGNATURE'] = Buffer.from(JSON.stringify(payment)).toString('base64');
}
const result = await handle(new Request(url, {method:'POST', headers}));
console.log(JSON.stringify([result.status,result.headers.has('PAYMENT-REQUIRED'),verifies,settles,
  await result.text(),result.headers.get('PAYMENT-RESPONSE')]));
db.close();
"""


class CapacityFixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "orders.db"
        self.now = int(time.time())
        self.db = sqlite3.connect(self.file)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT)")
        self.db.executescript(context_channel.SCHEMA)
        for order in ["a", "b"]:
            self.admit(order, self.now + 180)

    def admit(self, order, deadline, decision="approved"):
        snap = {"order_id": order, "status": "quoted", "guard": {"decision": decision},
                "quote": {"asset": "0.0.0", "network": "hedera:mainnet", "amount_atomic": "1234",
                          "deadline_unix_s": deadline, "estimated_seconds": 10}}
        with self.db:
            request = dict(json.loads((ROOT / "contracts/examples/order.json").read_text()), order_id=order)
            self.db.execute("INSERT OR REPLACE INTO admissions VALUES (?,?,?)", (order, json.dumps(request), json.dumps(snap)))
        if decision == "approved" and deadline > int(time.time()):
            self.measure(self.db, order)

    def measure(self, db, order, profile="a" * 64, counts=(100, 3840)):
        context_channel.request_check(db, order)
        owner = hashlib.sha256(b"fixture-worker").digest()
        job = context_channel.claim(db, owner)
        self.assertEqual(job["order_id"], order)
        docs = [{"position": p, "fits": n <= 3840, "prompt_tokens": n} for p, n in enumerate(counts)]
        report = {"request_sha256": hashlib.sha256(job["request_json"].encode()).hexdigest(),
                  "decision": "fits" if all(doc["fits"] for doc in docs) else "too_large",
                  "profile_sha256": profile, "check_sha256": "b" * 64, "context_tokens": 4096,
                  "reserved_output_tokens": 256, "documents": docs}
        self.assertTrue(context_channel.complete(db, owner, {"lease": job["lease"], "report": report}))

    def offer(self, seconds=250):
        subprocess.run(["python3", "runtime/delivery.py", self.file, "offer-capacity", "--seconds", str(seconds)],
                       cwd=ROOT, check=True, capture_output=True)


class CapacityTests(CapacityFixture):
    def request(self, order, action="challenge", pin="a" * 64, *, recipient="0.0.10", payer="0.0.20",
                base="https://local.invalid/", details=False):
        output = subprocess.check_output(["node", "--disable-warning=ExperimentalWarning", "--input-type=module",
                                         "-e", REQUEST, self.file, order, action, pin, recipient, payer, base], cwd=ROOT)
        result = json.loads(output)
        return result if details else result[:4]

    def test_renewable_offer_disconnect_concurrent_reservations_and_attempt_expiry(self):
        pin = "a" * 64
        owner = hashlib.sha256(b"fixture-worker").digest()
        self.db.executescript(SCHEMA)
        handler_for(self.file, "fixture-worker", capacity_window=60, capacity_profile=pin)
        for oid in ("a", "b"):
            self.admit(oid, self.now + 40)
        self.offer(250)  # Manual writes or a leftover offer cannot bypass enrollment.
        self.assertEqual(self.request("a"), [409, False, 0, 0])
        self.assertTrue(publish_capacity(self.db, owner, pin, pin, 60))
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(self.request, ("a", "b")))
        self.assertCountEqual([row[0] for row in outcomes], [402, 409])
        winner = self.db.execute("SELECT reserved_order FROM worker_capacity").fetchone()[0]
        self.assertTrue(publish_capacity(self.db, owner, pin, pin, 60))
        self.assertEqual(self.request(winner, "expireHeartbeat"), [409, False, 1, 0])
        self.assertEqual(self.request(winner), [409, False, 0, 0])
        self.assertEqual(self.request(winner, "pay"), [409, False, 0, 0])
        self.assertEqual(self.db.execute("SELECT count(*) FROM payment_attempts").fetchone(), (0,))
        self.assertEqual(self.db.execute("SELECT reserved_order FROM worker_capacity").fetchone(), (winner,))
        self.assertTrue(publish_capacity(self.db, owner, pin, pin, 60))
        with self.db:
            self.db.execute("UPDATE worker_offer_heartbeat SET max_window_s=45")
        self.assertEqual(self.request(winner), [409, False, 0, 0])  # original request window is 60
        self.assertTrue(publish_capacity(self.db, b"wrong-owner", pin, pin, 60))
        self.assertEqual(self.request(winner), [409, False, 0, 0])
        self.assertTrue(publish_capacity(self.db, owner, pin, pin, 60))
        self.assertEqual(self.request(winner)[0], 402)
        with self.db:
            self.db.execute("UPDATE worker_offer_heartbeat SET fresh_until_s=unixepoch()+3600")
        self.assertEqual(self.request(winner), [409, False, 0, 0])
        self.assertTrue(publish_capacity(self.db, owner, pin, pin, 60))
        self.assertEqual(self.request(winner, "pay"), [200, False, 1, 1])
        with self.db:
            self.db.execute("DELETE FROM worker_offer_heartbeat")
        self.assertEqual(self.request(winner, "pay"), [200, False, 0, 0])

    def test_disconnected_worker_stops_new_checkout_before_offer_horizon(self):
        from unittest.mock import patch
        pin = "a" * 64
        owner = hashlib.sha256(b"fixture-worker").digest()
        self.db.executescript(SCHEMA)
        handler_for(self.file, "fixture-worker", capacity_window=60, capacity_profile=pin)
        self.admit("a", self.now + 40)
        # Keep the queue, checkout, model proof and offer alive; stop only capacity heartbeats.
        with patch("worker_channel.OFFER_FRESH_SECONDS", 2):
            self.assertTrue(publish_capacity(self.db, owner, pin, pin, 60))
        self.assertEqual(self.request("a")[0], 402)
        expires, = self.db.execute("SELECT fresh_until_s FROM worker_offer_heartbeat").fetchone()
        time.sleep(max(0, expires - time.time()) + 0.05)
        self.assertEqual(self.request("a"), [409, False, 0, 0])
        self.assertGreater(self.db.execute("SELECT available_until_s FROM worker_capacity").fetchone()[0], expires)
        self.assertTrue(publish_capacity(self.db, owner, pin, pin, 60))
        self.assertEqual(self.request("a")[0], 402)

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
        with closing(sqlite3.connect(path)) as db:
            db.executescript(context_channel.SCHEMA)
            self.measure(db, sample["order_id"])
        env = dict(os.environ, NOGRA_WORKER_PROFILE_SHA256="a" * 64)
        self.assertEqual(subprocess.run(args, cwd=ROOT, capture_output=True,
                         env=dict(env, NOGRA_WORKER_PROFILE_SHA256="")).returncode, 1)
        challenge = json.loads(subprocess.check_output(args, cwd=ROOT, env=env))
        self.assertEqual(challenge["accepts"][0]["amount"], json.loads(stored)["quote"]["amount_atomic"])
        self.assertEqual(challenge["accepts"][0]["extra"]["orderId"], sample["order_id"])
        self.assertEqual(json.loads(subprocess.check_output(args, cwd=ROOT, env=env)), challenge)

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
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_orders").fetchone()[0], 0)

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
        with self.db:
            self.db.execute("UPDATE worker_capacity SET reserved_until_s=0")
        self.assertEqual(self.request("a", "pay"), [409, False, 0, 0])
        self.assertEqual(self.request("b")[0], 402)
        self.assertEqual(self.request("a", "pay"), [409, False, 0, 0])
        self.assertEqual(self.request("b", "withdraw"), [409, False, 1, 0])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone()[0], 0)

    def test_pinned_profile_and_all_document_bindings_required(self):
        self.offer()
        for pin in ("", "b" * 64, "bogus"):
            self.assertEqual(self.request("a", pin=pin), [409, False, 0, 0])
        with self.db:
            self.db.execute("UPDATE admissions SET request_json=request_json || ' ' WHERE order_id='a'")
        self.assertEqual(self.request("a"), [409, False, 0, 0])
        self.measure(self.db, "a")
        with self.db:
            self.db.execute("UPDATE admissions SET snapshot_json=snapshot_json || ' ' WHERE order_id='a'")
        self.assertEqual(self.request("a"), [409, False, 0, 0])
        self.measure(self.db, "a", counts=(3840, 3841))
        self.assertEqual(self.request("a"), [409, False, 0, 0])
        with self.db:
            self.db.execute("""UPDATE context_checks SET report=json_set(report,'$.decision','fits',
                        '$.documents',json_array(json_extract(report,'$.documents[0]'))) WHERE order_id='a'""")
        self.assertEqual(self.request("a"), [409, False, 0, 0])
        self.assertEqual(self.db.execute("SELECT reserved_order FROM worker_capacity").fetchone(), (None,))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (0,))

    def test_invalid_times_or_missing_worker_lease_fail_closed(self):
        self.offer()
        for update in ("fresh_until=lease_until+1", "lease_until=0", "owner=NULL", "lease_sha=NULL"):
            with self.subTest(update=update):
                with self.db:
                    self.db.execute("UPDATE context_checks SET " + update + " WHERE order_id='a'")
                self.assertEqual(self.request("a"), [409, False, 0, 0])
                with self.db:
                    self.db.execute("DELETE FROM context_checks WHERE order_id='a'")
                self.measure(self.db, "a")
        with self.db:
            self.db.execute("UPDATE worker_capacity SET available_until_s='corrupt'")
        self.assertEqual(self.request("a"), [409, False, 0, 0])

    def test_operational_database_bare_endpoint_cannot_claim(self):
        self.offer()
        self.assertEqual(self.request("a", "bareChallenge"), [409, False, 0, 0])
        self.assertEqual(self.request("a")[0], 402)
        self.assertEqual(self.request("a", "barePay"), [409, False, 0, 0])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (0,))

    def test_reassigned_slot_during_verify_cannot_create_a_pending_attempt(self):
        self.offer()
        self.assertEqual(self.request("a")[0], 402)
        self.assertEqual(self.request("a", "loseSlot"), [409, False, 1, 0])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (0,))

    def test_proof_loss_during_verify_leaves_no_attempt(self):
        self.offer()
        for action in ("expire", "swap"):
            self.assertEqual(self.request("a")[0], 402)
            self.assertEqual(self.request("a", action), [409, False, 1, 0])
            self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (0,))
            with self.db:
                self.db.execute("DELETE FROM context_checks WHERE order_id='a'")
            self.measure(self.db, "a")

    def test_renewed_proof_cannot_change_bytes_covered_by_challenge(self):
        self.offer()
        self.assertEqual(self.request("a")[0], 402)
        with self.db:
            self.db.execute("UPDATE admissions SET request_json=request_json || ' ' WHERE order_id='a'")
        self.measure(self.db, "a")
        self.assertEqual(self.request("a", "pay"), [409, False, 0, 0])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (0,))

    def test_concurrent_payments_one_settle_and_exact_replay_after_expiry(self):
        self.offer()
        self.assertEqual(self.request("a")[0], 402)
        with ThreadPoolExecutor(max_workers=2) as callers:
            results = list(callers.map(lambda _: self.request("a", "pay"), range(2)))
        self.assertTrue(all(result[0] in (200, 202) for result in results))
        self.assertEqual(sum(r[3] for r in results), 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (1,))
        with self.db:
            self.db.execute("DELETE FROM context_checks")
            self.db.execute("UPDATE admissions SET snapshot_json='{}'")
        self.assertEqual(self.request("a", "pay", pin=""), [200, False, 0, 0])
        self.assertEqual(self.request("a", "different"), [409, False, 0, 0])

    def test_pending_exact_replay_after_profile_change(self):
        self.offer()
        self.assertEqual(self.request("a")[0], 402)
        self.assertEqual(self.request("a", "pending"), [202, False, 1, 1])
        self.assertEqual(self.request("a", "pay", pin="b" * 64), [202, False, 0, 0])

    def test_expiry_during_slot_update_prevents_challenge_and_pending_attempt(self):
        self.offer()
        self.assertEqual(self.request("a", "slowChallenge"), [409, False, 0, 0])
        self.assertEqual(self.db.execute("SELECT reserved_order FROM worker_capacity").fetchone(), (None,))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM checkout_bindings").fetchone(), (0,))
        self.measure(self.db, "a")
        self.assertEqual(self.request("a")[0], 402)
        self.assertEqual(self.request("a", "slowClaim"), [409, False, 1, 0])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (0,))

    def assert_replay_after_rotation(self, action, status):
        self.offer()
        self.assertEqual(self.request("a")[0], 402)
        initial = self.request("a", action, details=True)
        self.assertEqual(initial[:4], [status, False, 1, 1])
        self.assertEqual(json.loads(initial[4])["recipient"], "0.0.10")
        for merchant, payer in [("0.0.11", "0.0.20"), ("0.0.10", "0.0.21"), ("0.0.11", "0.0.21")]:
            replay = self.request("a", "pay", recipient=merchant, payer=payer, details=True)
            self.assertEqual(replay, [status, False, 0, 0, *initial[4:]])
        for base in ("https://other.invalid/", "https://local.invalid/other/"):
            wrong = self.request("a", "pay", base=base, details=True)
            self.assertEqual(wrong, [404, False, 0, 0, "", None])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone(), (1,))

    def test_settled_receipt_survives_merchant_and_fee_payer_rotation(self):
        self.assert_replay_after_rotation("pay", 200)

    def test_pending_receipt_survives_merchant_and_fee_payer_rotation(self):
        self.assert_replay_after_rotation("pending", 202)

    def test_changed_admission_preserves_paid_reservation_and_receipt(self):
        self.offer()
        self.assertEqual(self.request("a")[0], 402)
        original = self.request("a", "pay", details=True)
        self.assertEqual(original[:4], [200, False, 1, 1])
        for column in ("request_json", "snapshot_json"):
            raw = self.db.execute(f"SELECT {column} FROM admissions WHERE order_id='a'").fetchone()[0]
            for changed in (raw + "\n", "{broken"):
                with self.db:
                    self.db.execute(f"UPDATE admissions SET {column}=? WHERE order_id='a'", (changed,))
                with self.assertRaises(PaymentConflict):
                    enqueue(self.db, "a", "0.0.10")
                self.assertEqual(self.db.execute("SELECT reserved_order FROM worker_capacity").fetchone(), ("a",))
                self.assertEqual(self.db.execute("SELECT COUNT(*) FROM deliveries").fetchone(), (0,))
                self.assertEqual(self.db.execute("SELECT COUNT(*) FROM paid_deliveries").fetchone(), (0,))
                self.assertEqual(self.request("a", "pay", details=True), [200, False, 0, 0, *original[4:]])
            with self.db:
                self.db.execute(f"UPDATE admissions SET {column}=? WHERE order_id='a'", (raw,))
        self.assertEqual(enqueue(self.db, "a", "0.0.10"), "queued")
        self.assertEqual(enqueue(self.db, "a", "0.0.10"), "queued")
        self.assertEqual(self.db.execute("SELECT reserved_order FROM worker_capacity").fetchone(), (None,))
        with self.db:
            self.db.execute("UPDATE admissions SET snapshot_json=snapshot_json || ' ' WHERE order_id='a'")
        with self.assertRaises(PaymentConflict):
            enqueue(self.db, "a", "0.0.10")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM paid_deliveries").fetchone(), (1,))
        self.assertEqual(self.request("a", "pay", details=True), [200, False, 0, 0, *original[4:]])
