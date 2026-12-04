"""Private text-inference reservation and delivery binding for the shared worker slot."""
import hashlib
import json
import re
import time

from delivery import PaymentConflict, enqueue_transaction, settled_receipt


SCHEMA = """
CREATE TABLE IF NOT EXISTS inference_reservations (
    order_id TEXT PRIMARY KEY NOT NULL REFERENCES checkout_bindings(order_id),
    buyer_digest TEXT NOT NULL, prompt_tokens INTEGER NOT NULL
)
"""
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
HASH = re.compile(r"[a-f0-9]{64}")
SERVICE = "text-inference"
CONTEXT_TOKENS = 4096


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def is_inference(data):
    return (isinstance(data, dict) and type(data.get("version")) is int
            and data["version"] == 2 and data.get("service_id") == SERVICE)


def execution_request(order):
    return {key: order[key] for key in ("model", "prompt", "max_output_tokens")}


def read_admission(db, order_id):
    row = db.execute("""
        SELECT request_json,snapshot_json,token_digest FROM admissions JOIN result_readers USING(order_id)
        WHERE order_id=? AND length(CAST(request_json AS BLOB))<=262144
          AND length(CAST(snapshot_json AS BLOB))<=262144
    """, (order_id,)).fetchone()
    if row is None:
        raise ValueError("inference admission unavailable")
    raw, saved, buyer = row
    order, snapshot = json.loads(raw), json.loads(saved)
    terms = snapshot.get("quote", {})
    if (not is_inference(order) or not is_inference(snapshot)
            or order.get("order_id") != order_id or snapshot.get("order_id") != order_id
            or snapshot.get("status") != "quoted" or snapshot.get("guard", {}).get("decision") != "approved"
            or order.get("model") != snapshot.get("model") or order.get("max_output_tokens") != snapshot.get("max_output_tokens")
            or type(terms.get("deadline_unix_s")) is not int or type(terms.get("estimated_seconds")) is not int
            or terms["estimated_seconds"] <= 0 or not isinstance(buyer, str) or not HASH.fullmatch(buyer)):
        raise ValueError("invalid inference admission")
    return order, terms, buyer, (sha(raw), sha(saved))


def candidate(db, body):
    if set(body) != {"order_id"} or not isinstance(body["order_id"], str) or not ID.fullmatch(body["order_id"]):
        raise ValueError("invalid inference order ID")
    with db:
        db.execute("BEGIN")
        order, quote, _, hashes = read_admission(db, body["order_id"])
        if quote["deadline_unix_s"] <= time.time():
            raise ValueError("inference quote expired")
        return {"order_id": body["order_id"], "request": execution_request(order),
                "request_sha256": hashes[0], "snapshot_sha256": hashes[1]}


def reserve(db, owner, profile, body):
    if (set(body) != {"order_id", "request_sha256", "snapshot_sha256", "profile_sha256", "prompt_tokens"}
            or not isinstance(body["order_id"], str) or not ID.fullmatch(body["order_id"])
            or type(body["prompt_tokens"]) is not int or body["prompt_tokens"] < 1):
        raise ValueError("invalid inference measurement")
    order_id = body["order_id"]
    with enqueue_transaction(db):
        order, quote, buyer, hashes = read_admission(db, order_id)
        deadline, estimate = quote["deadline_unix_s"], quote["estimated_seconds"]
        if (hashes != (body["request_sha256"], body["snapshot_sha256"]) or profile != body["profile_sha256"]
                or body["prompt_tokens"] + order["max_output_tokens"] > CONTEXT_TOKENS):
            return False
        binding = db.execute("SELECT request_sha,snapshot_sha,profile_sha FROM checkout_bindings WHERE order_id=?",
                             (order_id,)).fetchone()
        prior = db.execute("SELECT buyer_digest,prompt_tokens FROM inference_reservations WHERE order_id=?",
                           (order_id,)).fetchone()
        if (binding or prior) and (binding != (*hashes, profile) or prior != (buyer, body["prompt_tokens"])):
            return False
        if not prior and db.execute("SELECT 1 FROM sqlite_schema WHERE name='payment_attempts' AND type='table'").fetchone():
            if db.execute("SELECT 1 FROM payment_attempts WHERE order_id=?", (order_id,)).fetchone():
                return False
        # Same slot and authenticated offer as extraction. SQLite's clock also guards the write.
        changed = db.execute("""
            UPDATE worker_capacity SET reserved_order=?,reserved_until_s=?
            WHERE slot=1 AND available_until_s>=? AND unixepoch('subsec')+?<=?
              AND (reserved_order=? OR reserved_order IS NULL OR reserved_until_s<=unixepoch('subsec'))
              AND NOT EXISTS (SELECT 1 FROM deliveries WHERE state IN ('queued','running') OR order_id=?)
              AND NOT EXISTS (SELECT 1 FROM worker_leases WHERE completed=0 AND expires_s>unixepoch('subsec'))
              AND EXISTS (SELECT 1 FROM worker_offer_heartbeat h
                WHERE h.slot=1 AND h.owner=? AND h.profile=? AND h.fresh_until_s>unixepoch('subsec')
                  AND h.fresh_until_s<=unixepoch()+15 AND ? BETWEEN 1 AND h.max_window_s)
        """, (order_id, deadline, deadline, estimate, deadline, order_id, order_id,
              owner, profile, order["delivery_window_secs"])).rowcount
        if not changed:
            return False
        if prior is None:
            db.execute("INSERT INTO checkout_bindings VALUES (?,?,?,?)", (order_id, *hashes, profile))
            db.execute("INSERT INTO inference_reservations VALUES (?,?,?)", (order_id, buyer, body["prompt_tokens"]))
        return True


def reservation(db, order_id):
    order, quote, buyer, hashes = read_admission(db, order_id)
    binding = db.execute("""
        SELECT request_sha,snapshot_sha,profile_sha,buyer_digest,prompt_tokens
        FROM checkout_bindings JOIN inference_reservations USING(order_id) WHERE order_id=?
    """, (order_id,)).fetchone()
    if not binding or binding[:2] != hashes or binding[3] != buyer:
        raise PaymentConflict("inference reservation no longer matches the admission")
    return order, quote, binding[2], binding[4]


def enqueue_reserved(db, order_id, expires, recipient):
    # Called under the channel's BEGIN IMMEDIATE. No facilitator calls on this path.
    with enqueue_transaction(db):
        _, quote, _, _ = reservation(db, order_id)
        if expires != quote["deadline_unix_s"] or time.time() >= expires:
            raise ValueError("inference reservation expired")
        receipt = settled_receipt(db, order_id, quote, recipient)
        if time.time() >= expires:
            raise ValueError("inference reservation expired")
        db.execute("INSERT INTO deliveries(order_id,state,queued_s) VALUES (?,'queued',unixepoch())", (order_id,))
        db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)",
                   (order_id, receipt["transaction_id"], json.dumps(receipt)))
        db.execute("UPDATE worker_capacity SET reserved_order=NULL,reserved_until_s=NULL WHERE reserved_order=?", (order_id,))


def check_output(order, prompt_tokens, result):
    if (not is_inference(result) or set(result) != {"version", "service_id", "order_id", "model", "output_text", "usage", "output_sha256"}
            or result["order_id"] != order["order_id"] or result["model"] != order["model"]):
        raise ValueError("invalid inference result")
    text, usage = result["output_text"], result["usage"]
    if (not isinstance(text, str) or not text.strip() or len(text.encode("utf-8")) > 65536
            or sha(text) != result["output_sha256"] or not isinstance(usage, dict)
            or set(usage) != {"prompt_tokens", "completion_tokens", "total_tokens"}
            or any(type(n) is not int for n in usage.values()) or usage["prompt_tokens"] != prompt_tokens
            or not 1 <= usage["completion_tokens"] <= order["max_output_tokens"]
            or usage["total_tokens"] != prompt_tokens + usage["completion_tokens"]):
        raise ValueError("invalid inference output or usage")


def result_for(db, order_id, output):
    order, _, profile, prompt_tokens = reservation(db, order_id)
    request_json = json.dumps(execution_request(order), sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    if (not isinstance(output, dict) or output.get("service_id") != SERVICE or output.get("model") != order["model"]
            or output.get("request_sha256") != sha(request_json) or output.get("profile_sha256") != profile):
        raise ValueError("inference execution differs from the reservation")
    result = {"version": 2, "service_id": SERVICE, "order_id": order_id, "model": order["model"],
              "output_text": output.get("text"), "usage": output.get("usage"), "output_sha256": output.get("output_sha256")}
    check_output(order, prompt_tokens, result)
    return result


def check_delivered(db, order_id, result):
    order, _, _, prompt_tokens = reservation(db, order_id)
    check_output(order, prompt_tokens, result)
