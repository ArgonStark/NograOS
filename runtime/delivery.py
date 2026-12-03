#!/usr/bin/env python3
"""Queue an admitted local order or dispatch the next job to a loopback model."""
import argparse
from contextlib import closing, contextmanager
import fcntl
import json
from pathlib import Path
import re
import signal
import sqlite3
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workers/local"))
from extract import infer, verify_row


SCHEMA = """
CREATE TABLE IF NOT EXISTS worker_capacity (
    slot INTEGER PRIMARY KEY CHECK(slot=1), available_until_s INTEGER NOT NULL,
    reserved_order TEXT REFERENCES admissions(order_id), reserved_until_s INTEGER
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
CREATE TABLE IF NOT EXISTS delivery_rows (
    order_id TEXT NOT NULL REFERENCES deliveries(order_id), position INTEGER NOT NULL,
    row_json TEXT NOT NULL, inference_ms INTEGER NOT NULL,
    PRIMARY KEY (order_id, position)
);
"""


def settled_receipt(db, order_id, quote, recipient):
    if not re.fullmatch(r"0\.0\.[1-9][0-9]*", recipient):
        raise ValueError("expected a configured numeric HBAR recipient")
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
    if (challenge["x402Version"] != 2 or term["scheme"] != "exact"
            or term["extra"]["orderId"] != order_id or term["payTo"] != recipient
            or term["network"] != quote["network"] or term["network"] != "hedera:mainnet"
            or term["asset"] != quote["asset"] or term["asset"] != "0.0.0"
            or term["amount"] != quote["amount_atomic"]):
        raise ValueError("settlement does not match admission")
    return {"order_id": order_id, "network": term["network"], "asset": term["asset"],
            "amount_atomic": term["amount"], "recipient": recipient, "status": row[2],
            "transaction_id": row[1]}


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


def enqueue(db, order_id, recipient=None):
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT snapshot_json FROM admissions WHERE order_id=?", (order_id,)).fetchone()
        if row is None:
            raise ValueError("unknown admission")
        existing = db.execute("SELECT state FROM deliveries WHERE order_id=?", (order_id,)).fetchone()
        snapshot = json.loads(row[0])
        if snapshot["status"] != "quoted" or snapshot["guard"]["decision"] != "approved":
            raise ValueError("admission was declined")
        receipt = None
        if recipient is not None:
            receipt = settled_receipt(db, order_id, snapshot["quote"], recipient)
        if existing:
            prior = db.execute("SELECT receipt_json FROM paid_deliveries WHERE order_id=?",
                               (order_id,)).fetchone()
            if (json.loads(prior[0]) if prior else None) != receipt:
                raise ValueError("order already queued with different payment terms")
            return existing[0]
        now = int(time.time())
        if now >= snapshot["quote"]["deadline_unix_s"]:
            raise ValueError("delivery deadline elapsed")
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


@contextmanager
def worker_slot(database):
    # The kernel releases this host-local lock when a worker dies mid-document.
    with Path(str(database.resolve()) + ".worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError("worker slot busy") from exc
        yield


def dispatch(db, worker, model, port):
    while True:
        job = db.execute("""
            SELECT d.order_id, a.request_json, a.snapshot_json
            FROM deliveries d JOIN admissions a USING(order_id)
            WHERE d.state IN ('running','queued')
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
    run = sub.add_parser("work")
    run.add_argument("--model", required=True)
    run.add_argument("--port", type=int, default=8080)
    run.add_argument("--worker", default="local")
    args = parser.parse_args()
    with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=rw", uri=True)) as db:
        db.execute("PRAGMA foreign_keys=ON")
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
        main()
    except (OSError, sqlite3.Error, ValueError) as exc:
        sys.exit(f"nogra-delivery: {exc}")
