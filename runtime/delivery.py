#!/usr/bin/env python3
"""Queue an admitted local order or dispatch the next job to a loopback model."""
import argparse
from contextlib import closing, contextmanager
import fcntl
import hashlib
import json
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workers/local"))
from extract import ModelSlotBusy, infer, model_slot, verify_row


DEFAULT_INTAKE_BIN = Path(__file__).resolve().parents[1] / "target/debug/nogra-intake"

SCHEMA = """
CREATE TABLE IF NOT EXISTS worker_capacity (
    slot INTEGER PRIMARY KEY CHECK(slot=1), available_until_s INTEGER NOT NULL,
    reserved_order TEXT REFERENCES admissions(order_id), reserved_until_s INTEGER
);
CREATE TABLE IF NOT EXISTS checkout_bindings (
    order_id TEXT PRIMARY KEY NOT NULL REFERENCES admissions(order_id),
    request_sha TEXT NOT NULL, snapshot_sha TEXT NOT NULL, profile_sha TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
    order_id TEXT PRIMARY KEY REFERENCES admissions(order_id),
    state TEXT NOT NULL, queued_s INTEGER NOT NULL, started_s INTEGER,
    ended_s INTEGER, last_attempt_ns INTEGER, worker TEXT, result_json TEXT
);
CREATE TABLE IF NOT EXISTS paid_deliveries (
    order_id TEXT PRIMARY KEY REFERENCES deliveries(order_id),
    transaction_id TEXT UNIQUE NOT NULL, receipt_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS worker_leases (
    token_hash BLOB PRIMARY KEY NOT NULL, owner_hash BLOB NOT NULL,
    order_id TEXT NOT NULL REFERENCES deliveries(order_id), position INTEGER NOT NULL,
    job_digest BLOB NOT NULL, expires_s INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS renewable_worker_leases (
    token_hash BLOB PRIMARY KEY NOT NULL REFERENCES worker_leases(token_hash) ON DELETE CASCADE,
    attempt_deadline_s INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_rows (
    order_id TEXT NOT NULL REFERENCES deliveries(order_id), position INTEGER NOT NULL,
    row_json TEXT NOT NULL, inference_ms INTEGER NOT NULL,
    PRIMARY KEY (order_id, position)
);
"""


class PaymentConflict(ValueError):
    """Stored payment and delivery terms disagree."""


class DeliveryExpired(ValueError):
    """The original admission deadline has elapsed."""


def validate_recipient(recipient):
    if not re.fullmatch(r"0\.0\.[1-9][0-9]*", recipient):
        raise ValueError("expected a configured numeric HBAR recipient")


def settled_receipt(db, order_id, quote, recipient):
    validate_recipient(recipient)
    row = db.execute("""
        SELECT p.quote,a.transaction_id,a.status FROM payment_orders p
        JOIN payment_attempts a USING (order_id) WHERE order_id=?
    """, (order_id,)).fetchone()
    if not row or row[2] != "settled":
        raise ValueError("confirmed payment required")
    challenge = json.loads(row[0])
    terms = challenge["accepts"]
    if len(terms) != 1:
        raise ValueError("ambiguous payment terms")
    term = terms[0]
    tx = re.fullmatch(r"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))@[1-9][0-9]*\.[0-9]{9}", row[1])
    if not tx or tx[1] != term["extra"]["feePayer"]:
        raise PaymentConflict("transaction does not match the stored fee payer")
    if not re.fullmatch(r"[1-9][0-9]{0,18}", term["amount"]) or int(term["amount"]) > 2**63 - 1:
        raise ValueError("invalid payment amount")
    if (challenge["x402Version"] != 2 or term["scheme"] != "exact"
            or term["extra"]["orderId"] != order_id or term["payTo"] != recipient
            or term["network"] != quote["network"] or term["network"] != "hedera:mainnet"
            or term["asset"] != quote["asset"] or term["asset"] != "0.0.0"
            or term["amount"] != quote["amount_atomic"]):
        raise PaymentConflict("settlement does not match admission")
    if db.execute("SELECT 1 FROM sqlite_schema WHERE name='payment_mirror_receipts' AND type='table'").fetchone():
        mirror = db.execute("""
            SELECT transaction_id, consensus_timestamp FROM payment_mirror_receipts WHERE order_id=?
        """, (order_id,)).fetchone()
        if mirror and (mirror[0] != row[1] or not isinstance(mirror[1], str)
                       or not re.fullmatch(r"[0-9]+\.[0-9]{9}", mirror[1])):
            raise PaymentConflict("payment has no matching Mirror receipt")
    return {"order_id": order_id, "network": term["network"], "asset": term["asset"],
            "amount_atomic": term["amount"], "recipient": recipient, "status": row[2],
            "transaction_id": row[1]}


def verify_checkout_binding(db, order_id):
    # Legacy ledgers have no checkout binding. Modern reservations bind the
    # original request and quote bytes before settlement and private delivery.
    if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='checkout_bindings' AND type='table'").fetchone():
        return
    bound = db.execute("""
        SELECT b.request_sha,b.snapshot_sha,CAST(a.request_json AS BLOB),CAST(a.snapshot_json AS BLOB)
        FROM checkout_bindings b LEFT JOIN admissions a USING(order_id) WHERE b.order_id=?
    """, (order_id,)).fetchone()
    if bound and (not isinstance(bound[2], bytes) or not isinstance(bound[3], bytes)
                  or hashlib.sha256(bound[2]).hexdigest() != bound[0]
                  or hashlib.sha256(bound[3]).hexdigest() != bound[1]):
        raise PaymentConflict("admission bytes differ from checkout binding")


def has_matching_paid_receipt(db, order_id, quote):
    # A paid-delivery row is only a link. Re-read the canonical settlement
    # before serving the private result so an orphaned or altered link fails closed.
    paid = db.execute("SELECT transaction_id,receipt_json FROM paid_deliveries WHERE order_id=?",
                      (order_id,)).fetchone()
    if paid is None:
        return False
    if db.execute("""SELECT COUNT(*) FROM sqlite_schema
                     WHERE type='table' AND name IN ('payment_orders','payment_attempts')""").fetchone()[0] != 2:
        return False
    try:
        verify_checkout_binding(db, order_id)
        saved = json.loads(paid[1])
        receipt = settled_receipt(db, order_id, quote, saved["recipient"])
        return receipt == saved and paid[0] == receipt["transaction_id"]
    except (ValueError, KeyError, TypeError, RecursionError):
        return False


def offer_capacity(db, seconds):
    if not 1 <= seconds <= 86400:
        raise ValueError("availability must be 1 to 86400 seconds")
    with db:
        db.execute("BEGIN IMMEDIATE")
        until = int(time.time()) + seconds
        db.execute("""
            INSERT INTO worker_capacity(slot, available_until_s) VALUES(1, ?)
            ON CONFLICT(slot) DO UPDATE SET available_until_s=excluded.available_until_s
        """, (until,))
    return {"slots": 1, "available_until_s": until}


def validate_stored_request(raw, intake_bin):
    if not isinstance(raw, str):
        raise ValueError("invalid stored request")
    result = subprocess.run([intake_bin, "--validate-stdin"], input=raw.encode("utf-8"),
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if result.returncode == 2:
        raise ValueError("stored request violates the order contract")
    if result.returncode:
        raise OSError("intake validator failed")


@contextmanager
def enqueue_transaction(db):
    if not db.in_transaction:
        with db:
            db.execute("BEGIN IMMEDIATE")
            yield
        return
    # Worker claims already hold BEGIN IMMEDIATE. Roll back this order alone if
    # its receipt conflicts, so unrelated queued work can still receive a lease.
    db.execute("SAVEPOINT enqueue_order")
    try:
        yield
    except BaseException:
        db.execute("ROLLBACK TO enqueue_order")
        raise
    finally:
        db.execute("RELEASE enqueue_order")


def enqueue(db, order_id, recipient=None, *, intake_bin=None):
    with enqueue_transaction(db):
        verify_checkout_binding(db, order_id)
        row = db.execute("SELECT snapshot_json,request_json FROM admissions WHERE order_id=?", (order_id,)).fetchone()
        if row is None:
            raise ValueError("unknown admission")
        existing = db.execute("SELECT state FROM deliveries WHERE order_id=?", (order_id,)).fetchone()
        snapshot = json.loads(row[0])
        order = json.loads(row[1])
        # This queue leases extraction documents and persists extraction rows only.
        if (not isinstance(order, dict) or order.get("version", 1) != 1 or "service_id" in order
                or snapshot.get("version", 1) != 1 or "service_id" in snapshot):
            raise ValueError("order service is unsupported by the extraction queue")
        if snapshot["status"] != "quoted" or snapshot["guard"]["decision"] != "approved":
            raise ValueError("admission was declined")
        receipt = None
        if recipient is not None:
            if snapshot["order_id"] != order_id or order["order_id"] != order_id:
                raise PaymentConflict("stored admission belongs to another order")
            if type(snapshot["quote"]["deadline_unix_s"]) is not int:
                raise ValueError("invalid admission deadline")
            receipt = settled_receipt(db, order_id, snapshot["quote"], recipient)
        if existing:
            prior = db.execute("SELECT transaction_id,receipt_json FROM paid_deliveries WHERE order_id=?",
                               (order_id,)).fetchone()
            if prior is not None:
                try:
                    matches = (receipt is not None and prior[0] == receipt["transaction_id"]
                               and json.loads(prior[1]) == receipt)
                except (ValueError, TypeError, RecursionError):
                    matches = False
            else:
                matches = receipt is None
            if not matches:
                raise PaymentConflict("order already queued with different payment terms")
            return existing[0]
        if intake_bin is not None:
            validate_stored_request(row[1], intake_bin)
        now = int(time.time())
        if now >= snapshot["quote"]["deadline_unix_s"]:
            raise DeliveryExpired("delivery deadline elapsed")
        reserved = db.execute("""
            SELECT reserved_order FROM worker_capacity WHERE slot=1 AND reserved_until_s>?
        """, (now,)).fetchone()
        if reserved and (recipient is None or reserved[0] != order_id):
            raise ValueError("worker slot reserved for paid delivery")
        db.execute("INSERT INTO deliveries(order_id,state,queued_s) VALUES (?,'queued',?)", (order_id, now))
        if receipt is not None:
            db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)",
                       (order_id, receipt["transaction_id"], json.dumps(receipt)))
            db.execute("UPDATE worker_capacity SET reserved_order=NULL, reserved_until_s=NULL WHERE reserved_order=?",
                       (order_id,))
    return "queued"


def recover_settled(db, recipient, intake_bin=DEFAULT_INTAKE_BIN):
    validate_recipient(recipient)
    tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    missing = sorted({"admissions", "payment_orders", "payment_attempts"} - tables)
    report = {"queued": [], "needs_review": [], "missing_tables": missing}
    if missing:
        return report
    # The first delivery command may run after the payment process has already exited.
    db.executescript(SCHEMA)
    candidates = db.execute("SELECT order_id FROM payment_attempts WHERE status='settled' ORDER BY order_id").fetchall()
    for (order_id,) in candidates:
        try:
            if not isinstance(order_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", order_id):
                order_id = None
                raise ValueError("invalid order ID")
            before = db.total_changes
            enqueue(db, order_id, recipient, intake_bin=intake_bin)
            if db.total_changes > before:  # Another enqueue may have won since discovery.
                report["queued"].append(order_id)
            continue
        except DeliveryExpired:
            reason = "expired"
        except (PaymentConflict, sqlite3.IntegrityError):
            reason = "conflict"
        except (ValueError, KeyError, IndexError, TypeError, RecursionError):
            reason = "invalid"
        report["needs_review"].append({"order_id": order_id, "reason": reason})
    return report


class WorkerBusy(ValueError):
    pass


@contextmanager
def worker_slot(database):
    # The kernel releases this host-local lock when a worker dies mid-document.
    with Path(str(database.resolve()) + ".worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise WorkerBusy("worker slot busy") from exc
        yield


def dispatch(db, worker, model, port):
    try:
        with model_slot(port):
            return dispatch_in_slot(db, worker, model, port)
    except ModelSlotBusy:
        return {"status": "busy"}


def dispatch_in_slot(db, worker, model, port):
    # Both the local work command and remote claim hold worker_slot during selection.
    if db.execute("SELECT 1 FROM worker_leases WHERE completed=0 AND expires_s>?", (time.time(),)).fetchone():
        return {"status": "busy"}
    while True:
        job = db.execute("""
            SELECT d.order_id, a.request_json, a.snapshot_json
            FROM deliveries d JOIN admissions a USING(order_id)
            WHERE d.state IN ('running','queued')
              AND COALESCE(CASE WHEN json_valid(a.request_json)
                  THEN json_extract(a.request_json,'$.version') END,1) = 1
            ORDER BY COALESCE(d.last_attempt_ns, d.queued_s * 1000000000), d.rowid LIMIT 1
        """).fetchone()
        if job is None:
            return {"status": "idle"}
        order_id, request, snapshot = job
        order = json.loads(request)
        deadline = json.loads(snapshot)["quote"]["deadline_unix_s"]
        if time.time() < deadline:
            break
        with db:
            db.execute("UPDATE deliveries SET state='expired',ended_s=? WHERE order_id=?",
                       (int(time.time()), order_id))
    with db:
        db.execute("UPDATE deliveries SET state='running',started_s=COALESCE(started_s,?),last_attempt_ns=?,worker=? WHERE order_id=?",
                   (int(time.time()), time.time_ns(), worker, order_id))
    try:
        return process_order(db, order, deadline, model, port)
    except (TimeoutError, OSError, ValueError):
        if time.time() >= deadline:
            with db:
                db.execute("UPDATE deliveries SET state='expired',ended_s=? WHERE order_id=?",
                           (int(time.time()), order_id))
        raise


def process_order(db, order, deadline, model, port):
    order_id = order["order_id"]
    previous = db.execute("SELECT row_json FROM delivery_rows WHERE order_id=? ORDER BY position",
                          (order_id,)).fetchall()
    rows = [json.loads(row[0]) for row in previous]
    for pos in range(len(rows), len(order["documents"])):
        doc = order["documents"][pos]
        remaining = deadline - time.time()
        if remaining <= 0:
            raise TimeoutError("delivery deadline elapsed")
        start = time.monotonic()
        signal.setitimer(signal.ITIMER_REAL, remaining)
        try:
            answer = infer(order["question"], doc, model, port, remaining)
            row = verify_row(doc, answer)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
        elapsed_ms = round((time.monotonic() - start) * 1000)
        rows.append(row)
        with db:
            db.execute("BEGIN IMMEDIATE")
            if time.time() >= deadline:
                raise TimeoutError("delivery deadline elapsed")
            db.execute("INSERT INTO delivery_rows VALUES (?,?,?,?)", (order_id, pos, json.dumps(row), elapsed_ms))
            if len(rows) == len(order["documents"]):
                result = {"order_id": order_id, "rows": rows}
                db.execute("UPDATE deliveries SET state='delivered',ended_s=?,result_json=? WHERE order_id=?",
                           (int(time.time()), json.dumps(result), order_id))
    return {"order_id": order_id, "status": "delivered", "documents": len(rows)}


def timeout(signum, frame):
    raise TimeoutError("delivery deadline elapsed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    sub = parser.add_subparsers(dest="action", required=True)
    offer = sub.add_parser("offer-capacity", help="advertise this database's single local execution slot")
    offer.add_argument("--seconds", type=int, required=True)
    sub.add_parser("enqueue").add_argument("order_id")
    paid = sub.add_parser("enqueue-settled")
    paid.add_argument("order_id")
    paid.add_argument("--recipient", required=True, help="configured merchant account")
    recover = sub.add_parser("recover-settled", help="queue missing deliveries for settled payments")
    recover.add_argument("--recipient", required=True, help="configured merchant account")
    recover.add_argument("--intake-bin", type=Path, default=DEFAULT_INTAKE_BIN,
                         help="nogra-intake binary used to validate stored requests")
    run = sub.add_parser("work")
    run.add_argument("--model", required=True)
    run.add_argument("--port", type=int, default=8080)
    run.add_argument("--worker", default="local")
    status = sub.add_parser("status", help="private read-only seller projection for one order")
    status.add_argument("order_id")
    args = parser.parse_args()
    if args.action == "status":
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", args.order_id):
            raise ValueError("invalid order ID")
        from order_status import project
        with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            db.execute("BEGIN")
            view = project(db, args.order_id)
        print(json.dumps(view if view else {"order_id": args.order_id, "stage": "unknown"}))
        return 0 if view else 2
    with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=rw", uri=True)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        if args.action == "recover-settled":
            report = recover_settled(db, args.recipient, args.intake_bin.resolve())
            print(json.dumps(report))
            return 2 if report["needs_review"] or report["missing_tables"] else 0
        db.executescript(SCHEMA)
        if args.action == "offer-capacity":
            result = offer_capacity(db, args.seconds)
        elif args.action in {"enqueue", "enqueue-settled"}:
            result = {"order_id": args.order_id, "status": enqueue(db, args.order_id, getattr(args, "recipient", None))}
        else:
            if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", args.worker):
                raise ValueError("invalid worker label")
            signal.signal(signal.SIGALRM, timeout)
            with worker_slot(args.database):
                result = dispatch(db, args.worker, args.model, args.port)
        print(json.dumps(result))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, sqlite3.Error, ValueError) as exc:
        sys.exit(f"nogra-delivery: {exc}")
