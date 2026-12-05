#!/usr/bin/env python3
"""Paid-order text inference via one pinned remote vendor (worker-internal, not an HTTP route).

Invoked only by the paid-order worker after it has validated a finalized MAINNET HBAR receipt.
Callers never supply URLs, hosts or API keys. A reported vendor cost can only mark delivery
failed; it cannot undo a charge the vendor already incurred. Vendor prices and the HBAR quote
margin are operator-pinned and NOT re-verified here; refresh them before expiry (see note).
This module alone does not enable public checkout.
"""
from contextlib import closing
from dataclasses import dataclass
from decimal import Decimal
import hashlib
import http.client
import json
import os
import re
import sqlite3
import ssl
import time

MAX_OUTPUT_TOKENS = 256  # pinned by contracts/text-inference-result-v2.schema.json
MAX_PROMPT_BYTES = 8192
RESPONSE_LIMIT = 65536
TIMEOUT_S = 30
ANTHROPIC_VERSION = "2023-06-01"
ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
TX_ID = re.compile(r"^0\.0\.[1-9][0-9]{0,18}@[1-9][0-9]{0,18}\.[0-9]{9}$")
ACCOUNT = re.compile(r"^0\.0\.[1-9][0-9]{0,18}$")
MAX_TINYBAR = 9_223_372_036_854_775_807


@dataclass(frozen=True)
class Vendor:
    name: str
    host: str
    path: str
    model: str
    key_env: str
    max_cost_microusd: int  # operator-pinned worst case for MAX_OUTPUT_TOKENS + MAX_PROMPT_BYTES


# Operator allowlist. Deployment must require an expiring verified quote before selling these models.
VENDORS = {
    "openrouter-haiku45": Vendor("openrouter", "openrouter.ai", "/api/v1/chat/completions",
                                 "anthropic/claude-haiku-4.5", "NOGRA_OPENROUTER_KEY", 20_000),
    "openrouter-pinned": Vendor("openrouter", "openrouter.ai", "/api/v1/chat/completions",
                                "anthropic/claude-3.5-haiku", "NOGRA_OPENROUTER_KEY", 20_000),
    "anthropic-pinned": Vendor("anthropic", "api.anthropic.com", "/v1/messages",
                               "claude-3-5-haiku-20241022", "NOGRA_ANTHROPIC_KEY", 20_000),
}


class PaidError(ValueError):
    pass


def tinybar(value):
    if type(value) is not str or not re.fullmatch(r"[1-9][0-9]{0,18}", value) or int(value) > MAX_TINYBAR:
        raise PaidError("invalid tinybar amount")
    return int(value)


def validate_receipt(receipt, order_id, quote_tinybar, min_tinybar, recipient):
    """Finalized HBAR receipt shape; must be checked before any key lookup or network I/O."""
    keys = {"network", "asset", "order_id", "transaction_id", "amount_atomic", "status", "recipient"}
    if not isinstance(receipt, dict) or set(receipt) != keys:
        raise PaidError("receipt shape rejected")
    if receipt["network"] != "hedera:mainnet":
        raise PaidError("non-mainnet receipt rejected")
    if receipt["asset"] != "0.0.0" or receipt["status"] != "settled":
        raise PaidError("receipt is not a finalized native HBAR payment")
    if not isinstance(recipient, str) or not ACCOUNT.fullmatch(recipient) or receipt["recipient"] != recipient:
        raise PaidError("receipt recipient differs from the seller")
    if not isinstance(order_id, str) or not ID.fullmatch(order_id) or receipt["order_id"] != order_id:
        raise PaidError("receipt not tied to this order")
    if type(receipt["transaction_id"]) is not str or not TX_ID.fullmatch(receipt["transaction_id"]):
        raise PaidError("invalid transaction id")
    paid = tinybar(receipt["amount_atomic"])
    if type(quote_tinybar) is not int or type(min_tinybar) is not int or paid != quote_tinybar \
            or not 1 <= min_tinybar <= quote_tinybar:
        raise PaidError("payment does not match a sufficient quote")
    return dict(receipt)


def ensure_spend_table(db):
    db.execute("CREATE TABLE IF NOT EXISTS spend (order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE NOT NULL,"
               " vendor TEXT NOT NULL, reserved_microusd INTEGER NOT NULL, status TEXT NOT NULL,"
               " output_text TEXT, output_sha256 TEXT, usage TEXT, updated_at INTEGER NOT NULL)")


def open_ledger(path):
    db = sqlite3.connect(path, isolation_level=None)
    db.execute("PRAGMA journal_mode=WAL")
    ensure_spend_table(db)
    return db


def reserve(db, order_id, tx_id, vendor_key, clock, budget_microusd=None):
    """Atomically claim the order; optionally enforce a lifetime aggregate supplier budget."""
    cost = VENDORS[vendor_key].max_cost_microusd
    db.execute("BEGIN IMMEDIATE")
    try:
        if budget_microusd is not None:
            spent = db.execute("SELECT COALESCE(SUM(reserved_microusd), 0) FROM spend").fetchone()[0]
            if spent + cost > budget_microusd:
                raise PaidError("supplier budget exhausted")
        db.execute("INSERT INTO spend VALUES (?,?,?,?, 'reserved', NULL, NULL, NULL, ?)",
                   (order_id, tx_id, vendor_key, cost, int(clock())))
    except sqlite3.IntegrityError:
        db.execute("ROLLBACK")
        raise PaidError("order or receipt already used; no retry") from None
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def finish(db, order_id, status, clock, text=None, sha=None, usage=None):
    db.execute("UPDATE spend SET status=?, output_text=?, output_sha256=?, usage=?, updated_at=? WHERE order_id=?",
               (status, text, sha, json.dumps(usage) if usage else None, int(clock()), order_id))


def build(vendor, prompt, max_tokens=MAX_OUTPUT_TOKENS):
    msgs = [{"role": "user", "content": prompt}]
    body = {"model": vendor.model, "max_tokens": max_tokens, "messages": msgs}
    if vendor.name == "openrouter":
        body.update(stream=False, provider={"allow_fallbacks": False})
        if vendor == VENDORS["openrouter-haiku45"]:
            body["provider"].update(only=["anthropic"], max_price={"prompt": 1, "completion": 5, "request": 0})
        headers = {"Authorization": "Bearer " + os.environ[vendor.key_env]}
    else:
        headers = {"x-api-key": os.environ[vendor.key_env], "anthropic-version": ANTHROPIC_VERSION}
    headers.update({"Content-Type": "application/json", "Accept": "application/json"})
    return headers, json.dumps(body, separators=(",", ":")).encode()


def https_send(host, path, headers, body):
    ctx = ssl.create_default_context()  # verified TLS; http.client never follows redirects
    with closing(http.client.HTTPSConnection(host, 443, timeout=TIMEOUT_S, context=ctx)) as conn:
        conn.request("POST", path, body, headers)
        with closing(conn.getresponse()) as resp:
            return resp.status, resp.getheader("Content-Type", ""), resp.read(RESPONSE_LIMIT + 1)


def parse(vendor, raw, max_tokens=MAX_OUTPUT_TOKENS):
    obj = json.loads(raw, parse_float=Decimal)
    if vendor.name == "anthropic":
        if obj["type"] != "message" or obj["model"] != vendor.model or obj["stop_reason"] not in ("end_turn", "max_tokens"):
            raise PaidError("unexpected vendor response")
        if any(b["type"] != "text" for b in obj["content"]):
            raise PaidError("non-text output")
        text = "".join(b["text"] for b in obj["content"])
        p, c = obj["usage"]["input_tokens"], obj["usage"]["output_tokens"]
    else:
        choice, = obj["choices"]
        if obj["model"] != vendor.model or choice["message"].get("tool_calls") \
                or choice["finish_reason"] not in ("stop", "length"):
            raise PaidError("unexpected vendor response")
        text = choice["message"]["content"]
        p, c = obj["usage"]["prompt_tokens"], obj["usage"]["completion_tokens"]
        cost = obj["usage"].get("cost")  # OpenRouter credits; unknown or over-quote fails delivery
        if type(cost) not in (int, Decimal) or not 0 <= cost * 1_000_000 <= vendor.max_cost_microusd:
            raise PaidError("unknown or over-quote vendor charge")
    if not all(type(n) is int and n >= 1 for n in (p, c)) or p > MAX_PROMPT_BYTES or c > max_tokens:
        raise PaidError("inconsistent usage")
    if not isinstance(text, str) or not text.strip():
        raise PaidError("empty output")
    return text, {"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c}


def run_paid(order_id, prompt, receipt, *, vendor_key, quote_tinybar, min_tinybar, recipient,
             price_valid_until, ledger,
             transport=https_send, clock=time.time,
             max_output_tokens=MAX_OUTPUT_TOKENS, budget_microusd=None):
    """Called by the paid-order worker. vendor_key is chosen privately by the operator."""
    receipt = validate_receipt(receipt, order_id, quote_tinybar, min_tinybar, recipient)
    now = int(clock())
    if vendor_key not in VENDORS or type(price_valid_until) is not int or not now < price_valid_until <= now + 900:
        raise PaidError("vendor not allowlisted or pinned prices expired")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode()) > MAX_PROMPT_BYTES:
        raise PaidError("invalid prompt")
    if type(max_output_tokens) is not int or not 1 <= max_output_tokens <= MAX_OUTPUT_TOKENS:
        raise PaidError("invalid output token limit")
    if budget_microusd is not None and (type(budget_microusd) is not int or budget_microusd < 1):
        raise PaidError("invalid supplier budget")
    vendor = VENDORS[vendor_key]
    if not os.environ.get(vendor.key_env):
        raise PaidError("provider key missing")
    headers, body = build(vendor, prompt, max_output_tokens)
    reserve(ledger, order_id, receipt["transaction_id"], vendor_key, clock, budget_microusd)
    try:
        status, ctype, raw = transport(vendor.host, vendor.path, headers, body)
    except (OSError, http.client.HTTPException):
        finish(ledger, order_id, "uncertain", clock)  # vendor may have charged; never retried
        raise PaidError("vendor call uncertain; no retry or fallback") from None
    try:
        if status != 200 or len(raw) > RESPONSE_LIMIT or not ctype.lower().startswith("application/json"):
            raise PaidError("vendor refused or redirected")
        text, usage = parse(vendor, raw, max_output_tokens)
        sha = hashlib.sha256(text.encode()).hexdigest()
    except (PaidError, ValueError, KeyError, TypeError) as error:
        finish(ledger, order_id, "failed_delivery", clock)  # spend may already be incurred
        raise PaidError(str(error) if isinstance(error, PaidError) else "unexpected vendor response") from None
    finish(ledger, order_id, "completed", clock, text, sha, usage)
    return {"version": 1, "executor": "remote-inference", "order_id": order_id, "model": vendor_key,
            "output_text": text, "usage": usage, "output_sha256": sha}
