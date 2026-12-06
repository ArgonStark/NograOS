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
import admission_policy as ap

NETWORK = "hedera:mainnet"
SHA256 = re.compile(r"[a-f0-9]{64}")
USAGE_KEYS = ("prompt_tokens", "completion_tokens", "total_tokens")


def load_order(db, order_id):
    order = db.execute("SELECT order_id, model, prompt, max_output_tokens, amount_atomic, recipient,"
                       " price_valid_until, fee_payer, payment_url, verified_tx FROM hosted_orders WHERE order_id=?",
                       (order_id,)).fetchone()
    quote = db.execute("SELECT quote FROM payment_orders WHERE order_id=?", (order_id,)).fetchone()
    attempt = db.execute("SELECT transaction_id, status FROM payment_attempts WHERE order_id=?", (order_id,)).fetchone()
    if not order or not quote or not attempt:
        raise p.PaidError("order or payment not found")
    return order, quote[0], attempt


def native_terms(db, order_id):
    order = db.execute(
        """SELECT o.model,o.prompt,o.max_output_tokens,o.amount_atomic,o.recipient,
                  o.price_valid_until,o.buyer_account,o.verified_tx,o.consensus_timestamp,
                  o.mirror_url,n.proof
             FROM hosted_orders o JOIN hosted_native_invoices n USING(order_id)
            WHERE o.order_id=? AND o.verified_tx=n.transaction_id""",
        (order_id,),
    ).fetchone()
    if not order:
        raise p.PaidError("verified native payment not found")
    model, prompt, max_tokens, amount, recipient, valid_until, buyer, tx, consensus, mirror, raw = order
    if not (p.ACCOUNT.fullmatch(buyer) and p.ACCOUNT.fullmatch(recipient) and buyer != recipient
            and p.TX_ID.fullmatch(tx) and tx.startswith(buyer + "@")
            and re.fullmatch(r"[1-9]\d{9}\.\d{9}", consensus)
            and mirror == "https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/"
            + tx.replace("@", "-").rsplit(".", 1)[0] + "-" + tx.rsplit(".", 1)[1] + "?nonce=0&scheduled=false"):
        raise p.PaidError("native payment binding rejected")
    proof = json.loads(raw, object_pairs_hook=ap.unique_fields)
    if type(proof) is not dict:
        raise p.PaidError("native payment binding rejected")
    fee = proof.get("fee_atomic")
    expected = {"network": NETWORK, "asset": "0.0.0", "memo": order_id, "buyer": buyer, "recipient": recipient,
                "amount_atomic": amount, "fee_atomic": fee, "transaction_id": tx,
                "consensus_timestamp": consensus, "mirror_url": mirror}
    if proof != expected or type(fee) is not str or not re.fullmatch(r"(?:0|[1-9][0-9]{0,18})", fee):
        raise p.PaidError("native payment binding rejected")
    receipt = {"network": NETWORK, "asset": "0.0.0", "order_id": order_id, "transaction_id": tx,
               "amount_atomic": amount, "status": "settled", "recipient": recipient}
    return model, prompt, max_tokens, p.tinybar(amount), recipient, valid_until, receipt


def check_native_budget(ledger, env, reserve, now):
    daily = p.tinybar(env.get("NOGRA_HOSTED_DAILY_MICROUSD"))
    lifetime = p.tinybar(env.get("NOGRA_HOSTED_BUDGET_MICROUSD"))
    if not 1 <= daily <= min(500000, lifetime) or lifetime > 5000000:
        raise p.PaidError("invalid native supplier budget")
    total, today = ledger.execute(
        "SELECT COALESCE(SUM(reserved_microusd),0), "
        "COALESCE(SUM(CASE WHEN updated_at>? THEN reserved_microusd ELSE 0 END),0) FROM spend",
        (now - 86400,),
    ).fetchone()
    if total + reserve > lifetime or today + reserve > daily:
        raise p.PaidError("native supplier budget exhausted")


def frozen_policy(db, order_id, model, amount):
    row = db.execute("SELECT policy_json,policy_sha256,reserve_microusd FROM hosted_quote_policies WHERE order_id=?",
                     (order_id,)).fetchone()
    if not row:
        raise p.PaidError("missing model policy")
    raw, digest, reserve = row
    policy = ap.admit_policy(json.loads(raw, object_pairs_hook=ap.unique_fields))
    canonical = ap.LEGACY_MODEL if model == ap.LEGACY_ALIAS else model
    if (policy.canonical_json() != raw or policy.digest() != digest or policy.model != canonical or
            policy.reserve_microusd != reserve or policy.amount_atomic != amount):
        raise p.PaidError("stored model policy conflicts with invoice")
    return policy


def check_terms(order, quote_raw, attempt):
    order_id, model, prompt, max_tokens, amount, recipient, valid_until, payer_pin, payment_url, mirror_tx = order
    if type(model) is not str or type(prompt) is not str or type(max_tokens) is not int \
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
    if type(order_id) is not str or not p.ID.fullmatch(order_id):
        raise p.PaidError("invalid order id")
    uri = pathlib.Path(db_path).resolve(strict=True).as_uri() + "?mode=rw"
    with closing(sqlite3.connect(uri, uri=True, isolation_level=None, timeout=5)) as ledger:
        ledger.execute("BEGIN IMMEDIATE")
        try:
            if ledger.execute("PRAGMA application_id").fetchone()[0] != 0x4e484d31:
                raise p.PaidError("expected Mainnet hosted market database")
            native = (ledger.execute("SELECT 1 FROM sqlite_schema WHERE name='hosted_native_invoices'").fetchone()
                      and ledger.execute("SELECT 1 FROM hosted_native_invoices WHERE order_id=?", (order_id,)).fetchone())
            if native:
                terms = native_terms(ledger, order_id)
            else:
                terms = check_terms(*load_order(ledger, order_id))
            model, prompt, max_tokens, amount, recipient, _, receipt = terms
            p.validate_receipt(receipt, order_id, amount, 1, recipient)
            policy = frozen_policy(ledger, order_id, model, amount)
            tx = receipt["transaction_id"]
            p.ensure_spend_table(ledger)
            done = stored_result(ledger, order_id, model, max_tokens, tx)
            if done is not None:
                ledger.execute("COMMIT")
                return done
            if native:
                check_native_budget(ledger, env, policy.reserve_microusd, int(clock()))
            host, path, headers, body = ap.build_request(policy, prompt, max_tokens, env)
            # Quote admission already holds this exact amount. Persist the unique call before any network I/O.
            ledger.execute("INSERT INTO spend VALUES (?,?,?,?, 'reserved',NULL,NULL,NULL,?)",
                           (order_id, tx, model, policy.reserve_microusd, int(clock())))
            ledger.execute("COMMIT")
        except BaseException:
            if ledger.in_transaction:
                ledger.execute("ROLLBACK")
            raise
        try:
            status, ctype, raw = transport(host, path, headers, body)
        except Exception:
            p.finish(ledger, order_id, "uncertain", clock)
            raise p.PaidError("supplier call uncertain; reconciliation required") from None
        try:
            if status != 200 or len(raw) > p.RESPONSE_LIMIT or ctype.split(";")[0].strip().lower() != "application/json":
                raise p.PaidError("supplier refused delivery")
            text, usage = ap.check_response(policy, raw, max_tokens)
            sha = hashlib.sha256(text.encode("utf-8")).hexdigest()
            result = envelope(order_id, model, tx, text, sha, usage, max_tokens)
        except (ValueError, KeyError, TypeError, ArithmeticError):
            p.finish(ledger, order_id, "failed_delivery", clock)
            raise p.PaidError("invalid supplier result; reconciliation required") from None
        p.finish(ledger, order_id, "completed", clock, text, sha, usage)
        return result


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
