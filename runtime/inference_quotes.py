"""Request-bound text-inference sizing for quote previews on the private worker channel."""
import secrets

from context_channel import FRESH_SECONDS, LEASE_SECONDS
from inference_queue import CONTEXT_TOKENS, execution_request, read_admission, sha


SCHEMA = """
CREATE TABLE IF NOT EXISTS inference_quote_checks (
    order_id TEXT PRIMARY KEY NOT NULL REFERENCES admissions(order_id),
    request_sha TEXT NOT NULL, snapshot_sha TEXT NOT NULL, buyer_digest TEXT NOT NULL,
    deadline_s INTEGER NOT NULL, requested_ns INTEGER NOT NULL,
    lease_sha TEXT UNIQUE, owner BLOB, lease_until INTEGER,
    profile TEXT, prompt_tokens INTEGER, fresh_until INTEGER
)
"""
UNAVAILABLE = {"state": "unavailable"}


def worker_observation(db):
    heartbeat = db.execute("""
        SELECT fresh_until_s FROM worker_offer_heartbeat
        WHERE slot=1 AND typeof(fresh_until_s)='integer'
          AND fresh_until_s>unixepoch('subsec') AND fresh_until_s<=unixepoch()+15
    """).fetchone()
    return {"state": "recent", "valid_until_unix_s": heartbeat[0]} if heartbeat else UNAVAILABLE


def current_capacity(db, order, quote, owner, profile, fresh_until):
    if db.execute("""
        SELECT COUNT(*) FROM sqlite_schema WHERE type='table'
          AND name IN ('worker_offer_heartbeat','worker_capacity','deliveries','worker_leases')
    """).fetchone()[0] != 4:
        return UNAVAILABLE
    # Keep an offer tied to the same worker and measured model. This is a read of
    # the current slot, so a separate reservation or queued order can take it later.
    available = db.execute("""
        SELECT min(h.fresh_until_s,?,?) FROM worker_capacity w JOIN worker_offer_heartbeat h USING(slot)
        WHERE w.slot=1 AND h.owner=? AND h.profile=? AND typeof(h.fresh_until_s)='integer'
          AND h.fresh_until_s>unixepoch('subsec')
          AND h.fresh_until_s<=unixepoch()+15 AND typeof(h.max_window_s)='integer'
          AND h.max_window_s BETWEEN 1 AND 300 AND ? BETWEEN 1 AND h.max_window_s
          AND typeof(w.available_until_s)='integer' AND w.available_until_s>=?
          AND (w.reserved_order IS NULL OR
               (typeof(w.reserved_until_s)='integer' AND w.reserved_until_s<=unixepoch('subsec')))
          AND NOT EXISTS(SELECT 1 FROM deliveries WHERE state IN ('queued','running') OR order_id=?)
          AND NOT EXISTS(SELECT 1 FROM worker_leases WHERE completed=0 AND expires_s>unixepoch('subsec'))
          AND min(h.fresh_until_s,?,?)>unixepoch('subsec')
    """, (fresh_until, quote["deadline_unix_s"] - quote["estimated_seconds"], owner, profile,
          order["delivery_window_secs"], quote["deadline_unix_s"], order["order_id"], fresh_until,
          quote["deadline_unix_s"] - quote["estimated_seconds"])).fetchone()
    return {"state": "available", "valid_until_unix_s": available[0]} if available else UNAVAILABLE


def request_status(db, order_id, buyer, now_ns):
    db.execute(SCHEMA)
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = db.execute("SELECT unixepoch('subsec')").fetchone()[0]
        order, quote, saved_buyer, hashes = read_admission(db, order_id)
        deadline = quote["deadline_unix_s"]
        if buyer != saved_buyer or deadline <= now + quote["estimated_seconds"]:
            return UNAVAILABLE
        row = db.execute("""
            SELECT request_sha,snapshot_sha,buyer_digest,lease_until,profile,prompt_tokens,fresh_until,owner
            FROM inference_quote_checks WHERE order_id=?
        """, (order_id,)).fetchone()
        if row and row[:3] == (*hashes, buyer):
            _, _, _, lease, profile, tokens, fresh, owner = row
            if fresh and fresh > now:
                if tokens + order["max_output_tokens"] > CONTEXT_TOKENS:
                    return {"state": "too_large"}
                return current_capacity(db, order, quote, owner, profile, fresh)
            if lease and lease > now:
                return {"state": "checking"}
            if fresh is None:
                return UNAVAILABLE  # Pending work remains in its original position.
        db.execute("""
            INSERT INTO inference_quote_checks(order_id,request_sha,snapshot_sha,buyer_digest,deadline_s,requested_ns)
            VALUES (?,?,?,?,?,?)
            ON CONFLICT(order_id) DO UPDATE SET request_sha=excluded.request_sha,snapshot_sha=excluded.snapshot_sha,
                buyer_digest=excluded.buyer_digest,deadline_s=excluded.deadline_s,requested_ns=excluded.requested_ns,
                lease_sha=NULL,owner=NULL,lease_until=NULL,profile=NULL,prompt_tokens=NULL,fresh_until=NULL
        """, (order_id, *hashes, buyer, deadline, now_ns))
        return UNAVAILABLE


def claim(db, owner):
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = db.execute("SELECT unixepoch()").fetchone()[0]
        candidates = db.execute("""
            SELECT order_id,request_sha,snapshot_sha,buyer_digest FROM inference_quote_checks
            WHERE fresh_until IS NULL AND deadline_s>? AND (lease_until IS NULL OR lease_until<=?)
            ORDER BY requested_ns,order_id LIMIT 32
        """, (now, now)).fetchall()
        for order_id, request_sha, snapshot_sha, expected_buyer in candidates:
            try:
                order, quote, buyer, hashes = read_admission(db, order_id)
                deadline = quote["deadline_unix_s"]
                if hashes != (request_sha, snapshot_sha) or buyer != expected_buyer or deadline <= now + quote["estimated_seconds"]:
                    raise ValueError("stale inference quote")
            except ValueError:
                db.execute("DELETE FROM inference_quote_checks WHERE order_id=?", (order_id,))
                continue
            lease = secrets.token_urlsafe(32)
            expires = min(deadline, now + LEASE_SECONDS)
            db.execute("UPDATE inference_quote_checks SET owner=?,lease_sha=?,lease_until=? WHERE order_id=?",
                       (owner, sha(lease), expires, order_id))
            return {"lease": lease, "expires_unix_s": expires, "request": execution_request(order)}
    return None


def complete(db, owner, profile, body):
    if (set(body) != {"lease", "profile_sha256", "prompt_tokens"}
            or not isinstance(body["lease"], str) or len(body["lease"]) != 43
            or type(body["prompt_tokens"]) is not int or not 1 <= body["prompt_tokens"] <= 262144):
        raise ValueError("invalid inference quote measurement")
    if profile != body["profile_sha256"]:
        return False
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""
            SELECT order_id,request_sha,snapshot_sha,buyer_digest FROM inference_quote_checks
            WHERE lease_sha=? AND owner=? AND lease_until>unixepoch('subsec') AND fresh_until IS NULL
        """, (sha(body["lease"]), owner)).fetchone()
        if row is None:
            return False
        _, _, buyer, hashes = read_admission(db, row[0])
        if (*hashes, buyer) != row[1:]:
            return False
        return bool(db.execute("""
            UPDATE inference_quote_checks SET profile=?,prompt_tokens=?,fresh_until=min(deadline_s,unixepoch()+?),
                lease_sha=NULL,lease_until=NULL WHERE order_id=? AND lease_until>unixepoch('subsec')
                AND deadline_s>unixepoch('subsec')
        """, (profile, body["prompt_tokens"], FRESH_SECONDS, row[0])).rowcount)
