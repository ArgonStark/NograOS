#!/usr/bin/env python3
"""Deliver a mirrored Mainnet invoice from the private hosted market database."""
from contextlib import closing
import hashlib
import json
import os
import pathlib
import re
import sqlite3
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import paid_inference as p

MIN_ENV = "NOGRA_HOSTED_MIN_TINYBAR"
BUDGET_ENV = "NOGRA_HOSTED_BUDGET_MICROUSD"
NETWORK = "hedera:mainnet"
POSITIVE = re.compile(r"[1-9][0-9]{0,18}")
SHA256 = re.compile(r"[a-f0-9]{64}")
USAGE_KEYS = ("prompt_tokens", "completion_tokens", "total_tokens")


def positive_int64(env, name):
    value = env.get(name)
    if type(value) is not str or not POSITIVE.fullmatch(value) or int(value) > p.MAX_TINYBAR:
        raise p.PaidError("operator configuration missing or invalid")
    return int(value)


def load_order(db_path, order_id):
    if type(order_id) is not str or not p.ID.fullmatch(order_id):
        raise p.PaidError("invalid order id")
    uri = pathlib.Path(db_path).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, isolation_level=None, timeout=10)) as db:
        db.execute("BEGIN")  # one consistent snapshot of all three tables
        try:
            if db.execute("PRAGMA application_id").fetchone()[0] != 0x4e484d31:
                raise p.PaidError("expected Mainnet hosted market database")
            order = db.execute("SELECT order_id, model, prompt, max_output_tokens, amount_atomic, recipient,"
                               " price_valid_until, fee_payer, payment_url, verified_tx FROM hosted_orders WHERE order_id=?", (order_id,)).fetchone()
            quote = db.execute("SELECT quote FROM payment_orders WHERE order_id=?", (order_id,)).fetchone()
            attempt = db.execute("SELECT transaction_id, status FROM payment_attempts WHERE order_id=?",
                                 (order_id,)).fetchone()
        finally:
            db.execute("COMMIT")
    if not order or not quote or not attempt:
        raise p.PaidError("order or payment not found")
    return order, quote[0], attempt


def check_terms(order, quote_raw, attempt):
    order_id, model, prompt, max_tokens, amount, recipient, valid_until, payer_pin, payment_url, mirror_tx = order
    if model != "openrouter-haiku45" or type(prompt) is not str or type(max_tokens) is not int \
            or not 1 <= max_tokens <= p.MAX_OUTPUT_TOKENS or type(valid_until) is not int \
            or type(recipient) is not str or not p.ACCOUNT.fullmatch(recipient):
        raise p.PaidError("hosted order terms rejected")
    quote_tinybar = p.tinybar(amount)
    try:
        saved = json.loads(quote_raw) if type(quote_raw) is str else None
        url = saved["resource"]["url"]
        fee_payer = saved["accepts"][0]["extra"]["feePayer"]
    except (ValueError, KeyError, IndexError, TypeError):
        raise p.PaidError("stored quote rejected") from None
    if url != payment_url or fee_payer != payer_pin or type(fee_payer) is not str or not p.ACCOUNT.fullmatch(fee_payer):
        raise p.PaidError("stored quote rejected")
    # Byte-exact reproduction of the adapter's JSON.stringify(challenge) for these hosted terms.
    expected = {"x402Version": 2, "resource": {"url": url, "mimeType": "application/json"},
                "accepts": [{"scheme": "exact", "network": NETWORK, "asset": "0.0.0", "amount": amount,
                             "payTo": recipient, "maxTimeoutSeconds": 120,
                             "extra": {"feePayer": fee_payer, "orderId": order_id}}]}
    if json.dumps(expected, separators=(",", ":"), ensure_ascii=False) != quote_raw:
        raise p.PaidError("stored quote rejected")
    tx, status = attempt
    if status != "settled" or tx != mirror_tx or type(tx) is not str or not p.TX_ID.fullmatch(tx) \
            or not tx.startswith(fee_payer + "@"):
        raise p.PaidError("payment not settled for this quote")
    receipt = {"network": NETWORK, "asset": "0.0.0", "order_id": order_id, "transaction_id": tx,
               "amount_atomic": amount, "status": "settled", "recipient": recipient}
    return model, prompt, max_tokens, quote_tinybar, recipient, valid_until, receipt


def envelope(order_id, model, tx, text, sha, usage, max_tokens):
    if type(text) is not str or not text or type(sha) is not str or not SHA256.fullmatch(sha) \
            or hashlib.sha256(text.encode()).hexdigest() != sha or not isinstance(usage, dict) \
            or set(usage) != set(USAGE_KEYS) or not all(type(v) is int and v >= 1 for v in usage.values()) \
            or usage["completion_tokens"] > max_tokens \
            or usage["total_tokens"] != usage["prompt_tokens"] + usage["completion_tokens"]:
        raise p.PaidError("delivery record rejected")
    result = {"version": 2, "service_id": "text-inference", "order_id": order_id, "model": model,
              "output_text": text, "usage": {k: usage[k] for k in USAGE_KEYS}, "output_sha256": sha}
    return {"status": "completed", "transaction_id": tx, "result": result}


def stored_result(ledger, order_id, model, max_tokens, tx):
    row = ledger.execute("SELECT transaction_id, vendor, status, output_text, output_sha256, usage"
                         " FROM spend WHERE order_id=?", (order_id,)).fetchone()
    if row is None:
        return None
    stored_tx, vendor, status, text, sha, usage_raw = row
    if stored_tx != tx or vendor != model:
        raise p.PaidError("ledger conflicts with payment")
    if status != "completed":
        raise p.PaidError("delivery not completed; no retry")
    try:
        usage = json.loads(usage_raw)
    except (TypeError, ValueError):
        raise p.PaidError("delivery record rejected") from None
    return envelope(order_id, model, tx, text, sha, usage, max_tokens)


def deliver(db_path, order_id, env, *, transport=p.https_send, clock=time.time):
    """Vendor API keys are read by run_paid from os.environ; env carries operator config."""
    min_tinybar = positive_int64(env, MIN_ENV)
    budget = positive_int64(env, BUDGET_ENV)
    order, quote_raw, attempt = load_order(db_path, order_id)
    model, prompt, max_tokens, quote_tinybar, recipient, valid_until, receipt = \
        check_terms(order, quote_raw, attempt)
    p.validate_receipt(receipt, order_id, quote_tinybar, 1, recipient)
    tx = receipt["transaction_id"]
    with closing(p.open_ledger(db_path)) as ledger:
        done = stored_result(ledger, order_id, model, max_tokens, tx)
        if done is not None:
            return done  # reread even after pricing expired; no vendor call
        out = p.run_paid(order_id, prompt, receipt, vendor_key=model, quote_tinybar=quote_tinybar,
                         min_tinybar=min_tinybar, recipient=recipient, price_valid_until=valid_until,
                         ledger=ledger, transport=transport, clock=clock,
                         max_output_tokens=max_tokens, budget_microusd=budget)
        return envelope(order_id, model, tx, out["output_text"], out["output_sha256"], out["usage"], max_tokens)


def main(argv, env=None, *, transport=p.https_send, clock=time.time, out=None, err=None):
    env = os.environ if env is None else env
    out = sys.stdout if out is None else out
    err = sys.stderr if err is None else err
    try:
        if len(argv) != 2:
            raise p.PaidError("usage: hosted_delivery.py DB_PATH ORDER_ID")
        result = deliver(argv[0], argv[1], env, transport=transport, clock=clock)
        out.write(json.dumps(result, separators=(",", ":"), ensure_ascii=False) + "\n")
        return 0
    except p.PaidError as error:  # PaidError messages are fixed strings
        message, code = str(error), 1
    except Exception:
        message, code = "internal error", 2
    err.write(json.dumps({"error": message}) + "\n")
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
