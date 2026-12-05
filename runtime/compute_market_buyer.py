#!/usr/bin/env python3
"""Buyer side: order one fixed compute run from a pinned seller over restricted SSH and verify the result."""

import argparse
import json
import os
import re
import select
import subprocess
import sys
import time

from compute_lease import (
    CPU_LIMIT_NS, DIGEST, GUEST_RAM_BYTES, ID, MANIFEST_SHA256, MAX_SEED, MAX_TIME_MS, SERVICE, VCPUS,
    WALL_LIMIT_MS, Rejected, canonical, cost_tinybar, integer, matches, probe_report, read_input, strict_object, tinybar,
)
from compute_market_seller import MARKET, lease_terms
from compute_native_lease import digest


MAX_RESPONSE = 64 * 1024
HOST = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]{0,31}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}")
RESULT_FIELDS = {"version", "scope", "buyer_id", "order_id", "lease_id", "offer_id", "state", "reason", "guard",
                 "ledger", "proof", "proof_sha256", "binding_sha256"}


def ssh_transport(host, identity, known_hosts, port=22):
    """Pinned host key, one buyer key, no agent, no forwarding, no TTY and no remote command."""
    if not matches(host, HOST) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise Rejected("invalid_seller_address")
    argv = ["ssh", "-T", "-F", "/dev/null", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", "UserKnownHostsFile=" + known_hosts, "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
            "-o", "RequestTTY=no", "-i", identity, "-p", str(port), "--", host]

    def send(raw):
        deadline = time.monotonic() + 15
        output = bytearray()
        with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
            try:
                process.stdin.write(raw)
                process.stdin.close()
                while len(output) <= MAX_RESPONSE:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not select.select([process.stdout], [], [], remaining)[0]:
                        raise Rejected("transport_unavailable")
                    chunk = os.read(process.stdout.fileno(), min(4096, MAX_RESPONSE + 1 - len(output)))
                    if not chunk:
                        if process.wait(timeout=max(0, deadline - time.monotonic())) == 255:
                            raise Rejected("transport_unavailable")
                        return bytes(output)
                    output.extend(chunk)
                raise Rejected("invalid_seller_response")
            finally:
                if process.poll() is None:
                    process.kill()
    return send


def exchange(transport, request):
    raw = transport((canonical(request) + "\n").encode("utf-8"))
    if len(raw) > MAX_RESPONSE:
        raise Rejected("invalid_seller_response")
    try:
        body = json.loads(raw.decode("utf-8"), object_pairs_hook=strict_object)
    except (UnicodeDecodeError, ValueError, RecursionError) as error:
        raise Rejected("invalid_seller_response") from error
    if not isinstance(body, dict) or not integer(body.get("version"), 1, 1) or body.get("scope") != MARKET:
        raise Rejected("invalid_seller_response")
    if body.get("state") == "rejected":
        reason = body.get("reason")
        raise Rejected(reason if matches(reason, ID) else "seller_rejected")
    return body


def check_offer(offer):
    profile = {"service": SERVICE, "manifest_sha256": MANIFEST_SHA256, "network": False,
               "slots": 1, "guest_ram_bytes": GUEST_RAM_BYTES, "vcpus": VCPUS,
               "worker_cpu_limit_ns": CPU_LIMIT_NS, "wall_limit_ms": WALL_LIMIT_MS}
    prices = {"rate_tinybar_per_cpu_second", "maximum_cost_tinybar", "owner_ceiling_tinybar",
              "estimated_cost_tinybar"}
    if (not isinstance(offer, dict) or not matches(offer.get("offer_id"), DIGEST)
            or any(offer.get(key) != value or type(offer.get(key)) is not type(value)
                   for key, value in profile.items())
            or not integer(offer.get("observed_at_unix_ms"), 1, MAX_TIME_MS - WALL_LIMIT_MS)
            or not integer(offer.get("expires_at_unix_ms"), offer["observed_at_unix_ms"] + 1,
                           MAX_TIME_MS - WALL_LIMIT_MS)
            or not isinstance(offer.get("pricing"), dict) or set(offer["pricing"]) != prices
            or not all(tinybar(value) for value in offer["pricing"].values())):
        raise Rejected("invalid_offer")
    return offer


def fetch_offer(transport):
    body = exchange(transport, {"version": 1, "op": "offer"})
    if body.get("op") != "offer" or body.get("state") not in ("eligible", "unavailable"):
        raise Rejected("invalid_offer")
    check_offer(body.get("offer"))
    return body


def verify_result(result, *, buyer_id, order_id, offer, seed, ceiling, binary_sha256):
    if not matches(binary_sha256, DIGEST):
        raise Rejected("invalid_probe_pin")
    terms = lease_terms(check_offer(offer), buyer_id, order_id, seed, ceiling)
    if not isinstance(result, dict) or set(result) != RESULT_FIELDS:
        raise Rejected("invalid_market_result")
    body = {key: value for key, value in result.items() if key != "binding_sha256"}
    if digest(canonical(body)) != result["binding_sha256"]:
        raise Rejected("result_binding_mismatch")
    if (result["buyer_id"] != buyer_id or result["order_id"] != order_id
            or result["offer_id"] != terms["offer_id"] or result["lease_id"] != terms["lease_id"]):
        raise Rejected("result_owner_mismatch")
    expected_guard = {"decision": "approved", "request_ceiling_tinybar": ceiling, **offer["pricing"]}
    if (result["guard"] != expected_guard or not tinybar(ceiling)
            or int(offer["pricing"]["maximum_cost_tinybar"]) > int(ceiling)):
        raise Rejected("ceiling_mismatch")
    metered = None
    if result["state"] != "completed":
        if (result["state"] not in ("reserved", "running", "expired", "worker_lost")
                or result["proof"] is not None or result["proof_sha256"] is not None):
            raise Rejected("invalid_market_result")
    else:
        proof = result["proof"]
        expected = {"version": 1, "scope": "private_native_qa", "lease_id": terms["lease_id"],
                    "offer_id": terms["offer_id"], "service": SERVICE, "manifest_sha256": MANIFEST_SHA256,
                    "binary_sha256": binary_sha256, "request_sha256": digest(canonical(terms)),
                    "deadline_unix_ms": terms["deadline_unix_ms"]}
        if (not isinstance(proof, dict) or digest(canonical(proof)) != result["proof_sha256"]
                or any(proof.get(key) != value for key, value in expected.items())):
            raise Rejected("proof_mismatch")
        start = proof.get("started_at_unix_ms")
        if (not integer(start, offer["observed_at_unix_ms"], offer["expires_at_unix_ms"] - 1)
                or proof.get("run_deadline_unix_ms") != start + WALL_LIMIT_MS
                or not integer(proof.get("completed_at_unix_ms"), start, start + WALL_LIMIT_MS - 1)):
            raise Rejected("proof_deadline_mismatch")
        probe_report(proof.get("report"), seed)
        metered = cost_tinybar(proof["report"]["worker_cpu_ns"], offer["pricing"]["rate_tinybar_per_cpu_second"])
    if result["ledger"] != {"estimated_cost_tinybar": offer["pricing"]["estimated_cost_tinybar"],
                            "metered_cost_estimate_tinybar": metered, "realized_cost_tinybar": None}:
        raise Rejected("ledger_mismatch")
    return result


def order_terms(*, buyer_id, offer, order_id, seed, ceiling, binary_sha256):
    if (not matches(buyer_id, ID) or not matches(order_id, ID) or not matches(binary_sha256, DIGEST)
            or type(seed) is not int
            or not 0 <= seed <= MAX_SEED or not tinybar(ceiling)):
        raise Rejected("invalid_order")
    check_offer(offer)
    if int(offer["pricing"]["maximum_cost_tinybar"]) > int(ceiling):
        raise Rejected("request_cost_ceiling")
    return {"buyer_id": buyer_id, "order_id": order_id, "offer": offer, "seed": seed,
            "ceiling": ceiling, "binary_sha256": binary_sha256}


def place_order(transport, **inputs):
    terms = order_terms(**inputs)
    result = exchange(transport, {"version": 1, "op": "order", "order_id": terms["order_id"],
                                  "offer_id": terms["offer"]["offer_id"], "seed": terms["seed"],
                                  "max_cost_tinybar": terms["ceiling"]})
    return verify_result(result, **terms)


def fetch_result(transport, **inputs):
    terms = order_terms(**inputs)
    result = exchange(transport, {"version": 1, "op": "result", "order_id": terms["order_id"]})
    return verify_result(result, **terms)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True, help="user@seller, host key pinned in --known-hosts")
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--identity", required=True)
    parser.add_argument("--known-hosts", required=True)
    parser.add_argument("--buyer-id", required=True, help="identity the seller bound to this key")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("offer")
    order = commands.add_parser("order")
    result = commands.add_parser("result")
    for command in (order, result):
        command.add_argument("--order-id", required=True)
        command.add_argument("--seed", type=int, required=True)
        command.add_argument("--offer-file", required=True, help="saved output of the offer command")
        command.add_argument("--max-cost-tinybar", required=True)
        command.add_argument("--binary-sha256", required=True, help="independently approved seller binary checksum")
    args = parser.parse_args(argv)
    try:
        send = ssh_transport(args.host, args.identity, args.known_hosts, args.port)
        if args.action == "offer":
            report = fetch_offer(send)
        else:
            saved = read_input(args.offer_file)
            if not isinstance(saved, dict) or saved.get("state") != "eligible" or saved.get("scope") != MARKET:
                raise Rejected("invalid_offer")
            operation = place_order if args.action == "order" else fetch_result
            report = operation(send, buyer_id=args.buyer_id, offer=saved.get("offer"), order_id=args.order_id,
                               seed=args.seed, ceiling=args.max_cost_tinybar, binary_sha256=args.binary_sha256)
    except Rejected as error:
        print(canonical({"scope": MARKET, "state": "rejected", "reason": str(error)}))
        return 1
    except (OSError, subprocess.SubprocessError, ValueError):
        print(canonical({"scope": MARKET, "state": "rejected", "reason": "transport_unavailable"}))
        return 2
    print(canonical(report))
    return int(report["state"] not in ("eligible", "completed"))


if __name__ == "__main__":
    raise SystemExit(main())
