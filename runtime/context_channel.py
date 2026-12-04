"""Request and inspect a private worker's context measurement for a quoted order."""
import argparse
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import secrets
import sqlite3
import time


LEASE_SECONDS = 40
FRESH_SECONDS = 20
HASH = re.compile(r"[a-f0-9]{64}")
SCHEMA = """
CREATE TABLE IF NOT EXISTS context_checks (
    order_id TEXT PRIMARY KEY NOT NULL REFERENCES admissions(order_id),
    request_sha TEXT NOT NULL, snapshot_sha TEXT NOT NULL, deadline_s INTEGER NOT NULL,
    priority_ns INTEGER NOT NULL, lease_sha TEXT UNIQUE, owner BLOB, lease_until INTEGER,
    report TEXT, fresh_until INTEGER
);
"""


def sha(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def admission(db, order_id, now):
    row = db.execute("""
        SELECT request_json,snapshot_json FROM admissions WHERE order_id=?
        AND typeof(request_json)='text' AND length(CAST(request_json AS BLOB)) BETWEEN 1 AND 262144
        AND typeof(snapshot_json)='text' AND length(CAST(snapshot_json AS BLOB)) BETWEEN 1 AND 262144
    """, (order_id,)).fetchone()
    if not row:
        raise ValueError("admission unavailable")
    try:
        order, snapshot = map(json.loads, row)
        deadline = snapshot["quote"]["deadline_unix_s"]
        if (order["order_id"] == order_id == snapshot["order_id"] and snapshot["status"] == "quoted"
                and snapshot["guard"]["decision"] == "approved" and type(deadline) is int
                and now < deadline <= 2**63 - 1 and isinstance(order["documents"], list)
                and 1 <= len(order["documents"]) <= 16):
            return row[0], sha(row[0]), sha(row[1]), deadline, len(order["documents"])
    except (ValueError, KeyError, TypeError, RecursionError):
        pass
    raise ValueError("admission unavailable")


def request_check(db, order_id):
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = int(time.time())
        _, request_sha, snapshot_sha, deadline, _ = admission(db, order_id, now)
        current = status(db, order_id)
        if current["state"] != "unavailable":
            return current["state"]
        db.execute("""
            INSERT INTO context_checks(order_id,request_sha,snapshot_sha,deadline_s,priority_ns)
            VALUES(?,?,?,?,?)
            ON CONFLICT(order_id) DO UPDATE SET request_sha=excluded.request_sha,
                snapshot_sha=excluded.snapshot_sha, deadline_s=excluded.deadline_s,
                priority_ns=excluded.priority_ns, lease_sha=NULL, owner=NULL, lease_until=NULL,
                report=NULL, fresh_until=NULL
        """, (order_id, request_sha, snapshot_sha, deadline, time.time_ns()))
        return "pending"


def status(db, order_id):
    now = int(time.time())
    row = db.execute("""
        SELECT request_sha,snapshot_sha,lease_until,report,fresh_until FROM context_checks WHERE order_id=?
    """, (order_id,)).fetchone()
    unavailable = {"state": "unavailable"}
    if row is None:
        return unavailable
    try:
        _, request_sha, snapshot_sha, deadline, count = admission(db, order_id, now)
    except ValueError:
        return unavailable
    if (request_sha, snapshot_sha) != row[:2]:
        return unavailable
    lease_until, report, fresh_until = row[2:]
    if report is None:
        return {"state": "checking" if lease_until and now < lease_until else "pending"}
    if (type(fresh_until) is not int or type(lease_until) is not int
            or not now < fresh_until <= min(lease_until, deadline)):
        return unavailable
    try:
        report = json.loads(report)
        validate_report(report, request_sha, count)
    except (TypeError, ValueError, RecursionError):
        return unavailable
    if int(time.time()) >= fresh_until:
        return unavailable
    return {"state": report["decision"], "valid_until_unix_s": fresh_until, "report": report}


def claim(db, owner):
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = int(time.time())
        candidates = db.execute("""
            SELECT order_id,request_sha,snapshot_sha FROM context_checks
            WHERE report IS NULL AND deadline_s>? AND (lease_until IS NULL OR lease_until<=?)
            ORDER BY priority_ns,order_id LIMIT 32
        """, (now, now)).fetchall()
        for order_id, expected_request, expected_snapshot in candidates:
            try:
                raw, request_sha, snapshot_sha, deadline, _ = admission(db, order_id, now)
                if (request_sha, snapshot_sha) != (expected_request, expected_snapshot):
                    raise ValueError("admission changed")
            except ValueError:
                db.execute("DELETE FROM context_checks WHERE order_id=?", (order_id,))
                continue
            lease = secrets.token_urlsafe(32)
            until = min(deadline, now + LEASE_SECONDS)
            db.execute("""
                UPDATE context_checks SET owner=?, lease_sha=?, lease_until=?, priority_ns=? WHERE order_id=?
            """, (owner, sha(lease), until, time.time_ns(), order_id))
            return {"order_id": order_id, "lease": lease, "request_json": raw, "expires_unix_s": until}
    return None


def validate_report(report, request_sha, count):
    keys = {"decision", "request_sha256", "profile_sha256", "check_sha256", "context_tokens",
            "reserved_output_tokens", "documents"}
    if (not isinstance(report, dict) or set(report) != keys
            or not all(isinstance(report[k], str) and HASH.fullmatch(report[k])
                       for k in ("request_sha256", "profile_sha256", "check_sha256"))
            or report["request_sha256"] != request_sha
            or type(report["context_tokens"]) is not int or report["context_tokens"] != 4096
            or type(report["reserved_output_tokens"]) is not int or report["reserved_output_tokens"] != 256
            or not isinstance(report["documents"], list) or len(report["documents"]) != count):
        raise ValueError("invalid context report")
    for pos, doc in enumerate(report["documents"]):
        if (not isinstance(doc, dict) or set(doc) != {"position", "prompt_tokens", "fits"}
                or type(doc["position"]) is not int or doc["position"] != pos
                or type(doc["prompt_tokens"]) is not int or not 1 <= doc["prompt_tokens"] <= 262144
                or doc["fits"] is not (doc["prompt_tokens"] + 256 <= 4096)):
            raise ValueError("invalid document measurement")
    expected = "fits" if all(doc["fits"] for doc in report["documents"]) else "too_large"
    if report["decision"] != expected:
        raise ValueError("inconsistent decision")


def release(db, owner, body):
    if (set(body) != {"lease"} or not isinstance(body["lease"], str)
            or not re.fullmatch(r"[a-zA-Z0-9_-]{43}", body["lease"])):
        raise ValueError("invalid context lease")
    with db:
        db.execute("BEGIN IMMEDIATE")
        changed = db.execute("""
            UPDATE context_checks SET owner=NULL,lease_sha=NULL,lease_until=NULL,priority_ns=?
            WHERE owner=? AND lease_sha=? AND report IS NULL AND lease_until>?
        """, (time.time_ns(), owner, sha(body["lease"]), int(time.time())))
        return changed.rowcount == 1


def complete(db, owner, body):
    if (set(body) != {"lease", "report"} or not isinstance(body["lease"], str)
            or not re.fullmatch(r"[a-zA-Z0-9_-]{43}", body["lease"])):
        raise ValueError("invalid completion")
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = int(time.time())
        row = db.execute("""
            SELECT order_id,request_sha,snapshot_sha,lease_until,report,fresh_until
            FROM context_checks WHERE owner=? AND lease_sha=? AND lease_until>?
        """, (owner, sha(body["lease"]), now)).fetchone()
        if row is None:
            return False
        order_id, expected_request, expected_snapshot, until, saved, fresh_until = row
        try:
            _, request_sha, snapshot_sha, deadline, count = admission(db, order_id, now)
        except ValueError:
            return False
        if (request_sha, snapshot_sha) != (expected_request, expected_snapshot):
            return False
        validate_report(body["report"], request_sha, count)
        encoded = json.dumps(body["report"], sort_keys=True, separators=(",", ":"))
        now = int(time.time())
        if now >= min(until, deadline):
            return False
        if saved is not None:
            return now < fresh_until and saved == encoded
        db.execute("UPDATE context_checks SET report=?,fresh_until=? WHERE order_id=?",
                   (encoded, min(deadline, until, now + FRESH_SECONDS), order_id))
        return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("request", "status"))
    parser.add_argument("database", type=Path)
    parser.add_argument("order_id")
    args = parser.parse_args()
    try:
        mode = "rw" if args.action == "request" else "ro"
        with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=" + mode, uri=True, timeout=2)) as db:
            if args.action == "request":
                db.execute("PRAGMA foreign_keys=ON")
                db.executescript(SCHEMA)
                result = {"state": request_check(db, args.order_id)}
            else:
                result = status(db, args.order_id)
        print(json.dumps(result))
    except (sqlite3.Error, ValueError):
        parser.exit(1, "Context check unavailable.\n")
