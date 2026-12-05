"""Private read-only seller projection of one order from the canonical SQLite evidence.

The projection never contains request text, prompts, generated output, buyer
tokens or digests, worker leases or profile probes. Quote amounts and settled
receipts are reported as evidence only: this module never recognizes a sale,
income or realized profit. Mainnet transfer qualification stays with the
separate realized-revenue review.
"""
import hashlib
import json
import re
import time

from delivery import has_matching_paid_receipt, settled_receipt
from serve import read_delivery


def _tables(db):
    return {name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}


def _sha(data):
    return hashlib.sha256(data).hexdigest() if isinstance(data, bytes) else None


def _bindings(db, have, order_id):
    out = {"admission_binding": "absent", "buyer_binding": "absent"}
    if "checkout_bindings" in have:
        bound = db.execute("""
            SELECT b.request_sha,b.snapshot_sha,CAST(a.request_json AS BLOB),CAST(a.snapshot_json AS BLOB)
            FROM checkout_bindings b JOIN admissions a USING(order_id) WHERE b.order_id=?
        """, (order_id,)).fetchone()
        if bound:
            exact = (_sha(bound[2]), _sha(bound[3])) == (bound[0], bound[1])
            out["admission_binding"] = "exact" if exact else "mismatch"
    if {"inference_reservations", "result_readers"} <= have:
        pair = db.execute("""
            SELECT r.buyer_digest,x.token_digest FROM inference_reservations r
            LEFT JOIN result_readers x USING(order_id) WHERE r.order_id=?
        """, (order_id,)).fetchone()
        if pair:
            out["buyer_binding"] = "exact" if pair[1] is not None and pair[0] == pair[1] else "mismatch"
    return out


def _reservation(db, have, order_id, now):
    out = {}
    if "worker_capacity" in have:
        slot = db.execute("SELECT reserved_until_s FROM worker_capacity WHERE slot=1 AND reserved_order=?",
                          (order_id,)).fetchone()
        if slot:
            out["slot"] = "reserved" if type(slot[0]) is int and slot[0] > now else "reservation_lapsed"
            out["reserved_until_unix_s"] = slot[0]
    if "inference_reservations" in have:
        tokens = db.execute("SELECT prompt_tokens FROM inference_reservations WHERE order_id=?",
                            (order_id,)).fetchone()
        if tokens:
            out["reserved_prompt_tokens"] = tokens[0]
    if "inference_quote_checks" in have:
        check = db.execute("SELECT prompt_tokens,fresh_until,lease_until FROM inference_quote_checks WHERE order_id=?",
                           (order_id,)).fetchone()
        if check:
            tokens, fresh, lease = check
            state = ("measured" if fresh and fresh > now else "measurement_stale" if fresh
                     else "checking" if lease and lease > now else "pending")
            out["sizing"] = {"state": state, "prompt_tokens": tokens}
    return out


def _settlement(db, have, order_id, quote):
    if not {"payment_orders", "payment_attempts"} <= have:
        return {"state": "none"}
    row = db.execute("""
        SELECT a.status,o.quote FROM payment_attempts a LEFT JOIN payment_orders o USING(order_id)
        WHERE a.order_id=?
    """, (order_id,)).fetchone()
    if row is None:
        return {"state": "none"}
    if row[0] != "settled":
        return {"state": "pending" if row[0] == "pending_reconciliation" else "unknown"}
    try:
        term = json.loads(row[1])["accepts"][0]
        receipt = settled_receipt(db, order_id, quote, term["payTo"])
    except (ValueError, KeyError, TypeError, IndexError, RecursionError):
        return {"state": "inconsistent"}
    status = {"state": "settled", "transaction_id": receipt["transaction_id"], "evidence": "ledger"}
    if "payment_mirror_receipts" in have:
        marker = db.execute("SELECT consensus_timestamp FROM payment_mirror_receipts WHERE order_id=?",
                            (order_id,)).fetchone()
        if marker is not None:
            status.update(evidence="mirror_recorded", consensus_timestamp=marker[0])
    return status


def _delivery(db, have, order_id, service, quote):
    found = read_delivery(db, order_id)
    if not found:
        return None
    state, queued, started, ended, _, result_json, elapsed = found
    out = {"state": state, "queued_unix_s": queued, "started_unix_s": started, "ended_unix_s": ended,
           "completed_inference_ms": elapsed}
    if state == "delivered" and isinstance(result_json, str):
        result = json.loads(result_json)
        if service == "text-inference" and isinstance(result, dict):
            output = result.get("output_text")
            if result.get("order_id") == order_id and isinstance(output, str):
                digest = hashlib.sha256(output.encode("utf-8")).hexdigest()
                if digest == result.get("output_sha256"):
                    out["output_sha256"] = digest
                    usage = result.get("usage")
                    if isinstance(usage, dict):
                        keys = ("prompt_tokens", "completion_tokens", "total_tokens")
                        counts = [usage.get(k) for k in keys]
                        if all(type(count) is int and count > 0 for count in counts) and sum(counts[:2]) == counts[2]:
                            out["consumption"] = dict(zip(keys, counts))
        else:
            out["output_sha256"] = hashlib.sha256(result_json.encode("utf-8")).hexdigest()
            out["consumption"] = {"documents": len(result.get("rows", [])) if isinstance(result, dict) else None}
    if "paid_deliveries" in have:
        paid = db.execute("SELECT transaction_id FROM paid_deliveries WHERE order_id=?", (order_id,)).fetchone()
        out["receipt_binding"] = ("matched" if has_matching_paid_receipt(db, order_id, quote) else "mismatch") if paid else "absent"
    return out


def project(db, order_id, now=None):
    """Return the status projection, or None when no admission exists. Performs no writes."""
    now = time.time() if now is None else now
    have = _tables(db)
    if "admissions" not in have:
        return None
    row = db.execute("SELECT snapshot_json FROM admissions WHERE order_id=?", (order_id,)).fetchone()
    if row is None:
        return None
    snapshot = json.loads(row[0])
    if not isinstance(snapshot, dict) or snapshot.get("order_id") != order_id:
        raise ValueError("mismatched stored snapshot")
    quote = snapshot.get("quote") if isinstance(snapshot.get("quote"), dict) else {}
    guard = snapshot.get("guard") if isinstance(snapshot.get("guard"), dict) else {}
    service = snapshot.get("service_id", "evidence-extraction")
    deadline = quote.get("deadline_unix_s")
    estimate = quote.get("estimated_cost_atomic")
    if not isinstance(estimate, str) or not re.fullmatch(r"(?:0|[1-9][0-9]{0,18})", estimate):
        estimate = None
    out = {
        "order_id": order_id, "service": service,
        "admission": {"status": snapshot.get("status"), "decision": guard.get("decision"),
                      "quoted_amount_atomic": quote.get("amount_atomic"), "deadline_unix_s": deadline,
                      "estimated_seconds": quote.get("estimated_seconds")},
        "decision_cost": {"basis": "admission_estimate", "estimated_cost_atomic": estimate},
        **_bindings(db, have, order_id),
        "reservation": _reservation(db, have, order_id, now),
        "settlement": _settlement(db, have, order_id, quote),
        "delivery": _delivery(db, have, order_id, service, quote),
    }
    out["decision_cost"]["measured_inference_ms"] = (out["delivery"] or {}).get("completed_inference_ms")
    settlement, dlv = out["settlement"]["state"], out["delivery"]
    expired = type(deadline) is int and now >= deadline
    if snapshot.get("status") != "quoted" or guard.get("decision") != "approved":
        stage = "rejected"
    elif settlement == "inconsistent" or (dlv and dlv.get("receipt_binding") == "mismatch"):
        stage = "evidence_conflict"
    elif dlv:
        stage = dlv["state"]
    elif settlement == "settled":
        stage = "settled_awaiting_queue"
    elif settlement == "pending":
        stage = "settlement_pending"
    elif out["reservation"].get("slot") == "reserved":
        stage = "reserved"
    elif "sizing" in out["reservation"]:
        stage = "sizing"
    else:
        stage = "quote_only"
    if expired and stage in ("quote_only", "sizing", "reserved", "settlement_pending", "settled_awaiting_queue",
                             "queued", "running"):
        stage = "expired"
    out["stage"] = stage
    linked = bool(dlv and dlv.get("receipt_binding") == "matched")
    if stage == "evidence_conflict":
        out["recovery"] = "needs_review"
    elif settlement == "settled" and not linked:
        out["recovery"] = "needs_review" if expired else "recover_settled"
    else:
        out["recovery"] = "none"
    if stage == "evidence_conflict":
        outcome = "unverified"
    elif settlement == "settled" and stage == "expired":
        outcome = "loss_review"
    elif stage in ("expired", "rejected") and settlement != "settled":
        outcome = "no_sale"
    elif settlement == "settled" and linked:
        outcome = "settled_receipt_unqualified"
    else:
        outcome = "quote_only"
    # Receipts are not revenue until the separate mainnet qualification runs.
    out["economics"] = {"evidence": outcome, "sale_recognized": False,
                        "income_atomic": None, "realized_profit_atomic": None}
    return out
