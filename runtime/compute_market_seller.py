#!/usr/bin/env python3
"""Seller side of the private two-device compute path. Runs only as a restricted SSH forced command.

The buyer identity comes from the per-key forced command (--buyer). It never comes from the request.
One JSON request is read from stdin. The only executable is the pinned fixed probe used by the native lease runner.
"""

import argparse
from contextlib import closing
import json
import os
import signal
import sqlite3
import sys

from compute_lease import (
    DIGEST, ID, MAX_SEED, MAX_TIME_MS, SCHEMA, SCOPE, WALL_LIMIT_MS, Rejected, advance, build_offer, canonical,
    check_request, db_at, integer, matches, offer_reason, read_input, reserve, strict_object, tinybar,
)
from compute_native_lease import digest, read_view, run_lease, unix_ms
from compute_probe import run_probe, verified_probe


MARKET = "private_compute_market"
MAX_REQUEST = 4096
CONFIG_FIELDS = {"version", "scope", "database", "observation", "owner_policy", "probe_dir", "binary_sha256",
                 "buyers"}
OPS = {"offer": set(), "order": {"order_id", "offer_id", "seed", "max_cost_tinybar"}, "result": {"order_id"}}


def load_config(path):
    config = read_input(path)
    if (not isinstance(config, dict) or set(config) != CONFIG_FIELDS or not integer(config["version"], 1, 1)
            or config["scope"] != SCOPE or not matches(config["binary_sha256"], DIGEST)
            or not all(isinstance(config[key], str) and config[key]
                       for key in ("database", "observation", "owner_policy", "probe_dir"))
            or not isinstance(config["buyers"], list) or not all(matches(b, ID) for b in config["buyers"])):
        raise Rejected("invalid_seller_config")
    return config


def parse_request(raw):
    if len(raw) > MAX_REQUEST:
        raise Rejected("invalid_market_request")
    try:
        body = json.loads(raw.decode("utf-8"), object_pairs_hook=strict_object)
    except (UnicodeDecodeError, ValueError) as error:
        raise Rejected("invalid_market_request") from error
    op = body.get("op") if isinstance(body, dict) else None
    if (not isinstance(op, str) or op not in OPS or set(body) != {"version", "op", *OPS[op]}
            or not integer(body["version"], 1, 1)):
        raise Rejected("invalid_market_request")
    if op == "order" and (not matches(body["order_id"], ID) or not matches(body["offer_id"], DIGEST)
                          or not integer(body["seed"], 0, MAX_SEED) or not tinybar(body["max_cost_tinybar"])):
        raise Rejected("invalid_order")
    if op == "result" and not matches(body["order_id"], ID):
        raise Rejected("invalid_order")
    return body


def market_lease_id(buyer, order_id):
    # Namespaced per buyer so one buyer's order ID can never address another buyer's lease.
    return "m-" + digest(canonical([buyer, order_id]))[:48]


def lease_terms(offer, buyer, order_id, seed, ceiling):
    return {
        "version": 1, "scope": SCOPE, "lease_id": market_lease_id(buyer, order_id),
        "offer_id": offer["offer_id"], "service": offer["service"], "manifest_sha256": offer["manifest_sha256"],
        "seed": seed, "max_cost_tinybar": ceiling,
        "deadline_unix_ms": offer["expires_at_unix_ms"] + offer["wall_limit_ms"],
    }


def current_offer(config):
    return build_offer(read_input(config["observation"]), read_input(config["owner_policy"]))


def owner_result(buyer, order_id, view):
    native = view["native"]
    body = {"version": 1, "scope": MARKET, "buyer_id": buyer, "order_id": order_id,
            "lease_id": view["lease_id"], "offer_id": view["offer_id"], "state": view["state"],
            "reason": view["reason"], "guard": view["guard"], "ledger": view["ledger"],
            "proof": native["proof"] if native else None,
            "proof_sha256": native["proof_sha256"] if native else None}
    body["binding_sha256"] = digest(canonical(body))
    return body


def handle(config, buyer, request, *, prepare, execute, clock):
    if request["op"] == "offer":
        offer = current_offer(config)
        reason = offer_reason(offer, clock())
        return {"version": 1, "scope": MARKET, "op": "offer", "state": "unavailable" if reason else "eligible",
                "reason": reason, "offer": offer}
    order_id = request["order_id"]
    lease_id = market_lease_id(buyer, order_id)
    with closing(db_at(config["database"], "rwc")) as db:
        db.executescript(SCHEMA)
        if request["op"] == "order":
            prior = db.execute("SELECT offer_json FROM compute_leases WHERE lease_id=?", (lease_id,)).fetchone()
            offer = json.loads(prior["offer_json"]) if prior else current_offer(config)
            if request["offer_id"] != offer["offer_id"]:
                raise Rejected("lease_conflict" if prior else "offer_mismatch")
            lease_request = lease_terms(offer, buyer, order_id, request["seed"], request["max_cost_tinybar"])
            check_request(lease_request)
            reserve(db, offer, lease_request, clock)
            view = run_lease(db, lease_id, config["probe_dir"], config["binary_sha256"],
                             prepare=prepare, execute=execute, clock=clock)
        else:
            advance(db, "recover", lease_id, clock)
            view = read_view(db, lease_id)
        return owner_result(buyer, order_id, view)


def serve_raw(raw, config_path, buyer, *, prepare=verified_probe, execute=run_probe, clock=unix_ms):
    try:
        if not matches(buyer, ID):
            raise Rejected("buyer_not_authorized")
        config = load_config(config_path)
        if buyer not in config["buyers"]:
            raise Rejected("buyer_not_authorized")
        if not integer(clock(), 1, MAX_TIME_MS - WALL_LIMIT_MS):
            raise Rejected("invalid_clock")
        result = handle(config, buyer, parse_request(raw), prepare=prepare, execute=execute, clock=clock)
        code = 0 if result["state"] in ("eligible", "completed") else 1
    except Rejected as error:
        result, code = {"version": 1, "scope": MARKET, "state": "rejected", "reason": str(error)}, 1
    except (OSError, sqlite3.Error, ValueError, RecursionError):
        result, code = {"version": 1, "scope": MARKET, "state": "rejected", "reason": "seller_unavailable"}, 2
    return (canonical(result) + "\n").encode("utf-8"), code


def read_request():
    def timed_out(signum, frame):
        raise Rejected("request_timeout")

    previous = signal.signal(signal.SIGALRM, timed_out)
    signal.alarm(5)
    try:
        return sys.stdin.buffer.read(MAX_REQUEST + 1)
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--buyer", required=True, help="buyer identity injected by the seller's authorized_keys")
    parser.add_argument("config")
    args = parser.parse_args(argv)
    if os.environ.get("SSH_ORIGINAL_COMMAND"):
        # A buyer-supplied remote command is never interpreted; there is no exec channel.
        out, code = (canonical({"version": 1, "scope": MARKET, "state": "rejected",
                                "reason": "exec_channel_refused"}) + "\n").encode(), 1
    else:
        try:
            out, code = serve_raw(read_request(), args.config, args.buyer)
        except Rejected as error:
            out, code = (canonical({"version": 1, "scope": MARKET, "state": "rejected",
                                    "reason": str(error)}) + "\n").encode(), 1
    sys.stdout.buffer.write(out)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
