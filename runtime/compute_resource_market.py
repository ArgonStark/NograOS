#!/usr/bin/env python3
"""Quote and reserve CPU/RAM slots of the fixed compute.sum32.v1 KVM profile. Local staging only.

Supply is an operator-measured, HMAC-signed snapshot. Each slot is exactly the fixed lease profile:
one vCPU, the pinned guest RAM, the CPU-time ceiling and no network, devices, disk or user code.
Charges are estimates. No payment is executed, no endpoint is exposed and no VM is configured.
"""

import argparse
from contextlib import closing
import hashlib
import hmac
import json
from pathlib import Path
import sqlite3
import time

from compute_lease import (
    CPU_LIMIT_NS, DIGEST, GUEST_RAM_BYTES, ID, MANIFEST_SHA256, MAX_TIME_MS, MAX_TINYBAR, SCOPE, SERVICE,
    VCPUS, WALL_LIMIT_MS, Rejected, canonical, db_at, envelope, integer, matches, read_input, tinybar,
)

CPU_MS_PER_SLOT = CPU_LIMIT_NS // 1_000_000
MILLICORES_PER_SLOT = VCPUS * 1000
MIB = 1 << 20
MAX_UNIT = 2**53
MAX_SLOTS = 64
UNAVAILABLE_FIELDS = {"code", "command", "image", "disk", "guest_disk", "network", "raw_device", "workload_url"}
POLICY_FIELDS = {"rate_tinybar_per_cpu_second", "rate_tinybar_per_mib_second", "idle_reserve_cpu_millicores",
                 "idle_reserve_ram_bytes", "max_hold_ms", "supply_max_age_ms", "buyer_budget_tinybar"}
SUPPLY_FIELDS = {"operator_id", "measurement", "measured_at_unix_ms", "service", "manifest_sha256",
                 "cpu_millicores", "ram_bytes", "signature_hmac_sha256"}
KEY_FIELDS = {"operator_id", "hmac_key_hex"}
REQUEST_FIELDS = {"reservation_id", "buyer_id", "offer_id", "service", "manifest_sha256", "slots", "hold_ms",
                  "max_cost_tinybar", "deadline_unix_ms"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS compute_resource_reservations (
    reservation_id TEXT PRIMARY KEY NOT NULL,
    buyer_id TEXT NOT NULL,
    offer_id TEXT NOT NULL,
    request_json TEXT NOT NULL,
    offer_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','released','expired')),
    reason TEXT NOT NULL,
    slots INTEGER NOT NULL CHECK(slots > 0),
    millicores INTEGER NOT NULL,
    ram_bytes INTEGER NOT NULL,
    cpu_ms INTEGER NOT NULL,
    memory_byte_seconds INTEGER NOT NULL,
    cpu_charge_tinybar INTEGER NOT NULL,
    memory_charge_tinybar INTEGER NOT NULL,
    total_tinybar INTEGER NOT NULL,
    reserved_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS compute_resource_active ON compute_resource_reservations (state, expires_at_ms);
CREATE INDEX IF NOT EXISTS compute_resource_buyer ON compute_resource_reservations (buyer_id);
"""


def ceil_div(numerator, denominator):
    return -(-numerator // denominator)


def sign_supply(supply, key_hex):
    body = {key: value for key, value in supply.items() if key != "signature_hmac_sha256"}
    return hmac.new(bytes.fromhex(key_hex), canonical(body).encode("utf-8"), hashlib.sha256).hexdigest()


def check_policy(policy):
    envelope(policy, POLICY_FIELDS, "invalid_owner_policy")
    if not (tinybar(policy["rate_tinybar_per_cpu_second"]) and tinybar(policy["rate_tinybar_per_mib_second"])
            and tinybar(policy["buyer_budget_tinybar"])
            and integer(policy["idle_reserve_cpu_millicores"], 0, MAX_UNIT)
            and integer(policy["idle_reserve_ram_bytes"], 0, MAX_UNIT)
            and integer(policy["max_hold_ms"], 1, WALL_LIMIT_MS)
            and integer(policy["supply_max_age_ms"], 1, 300_000)):
        raise Rejected("invalid_owner_policy")


def check_supply(supply, key):
    envelope(key, KEY_FIELDS, "invalid_operator_key")
    if not matches(key["operator_id"], ID) or not matches(key["hmac_key_hex"], DIGEST):
        raise Rejected("invalid_operator_key")
    envelope(supply, SUPPLY_FIELDS, "invalid_supply")
    if supply["service"] != SERVICE or supply["manifest_sha256"] != MANIFEST_SHA256:
        raise Rejected("workload_unavailable")
    if (supply["measurement"] != "operator_measured" or not matches(supply["operator_id"], ID)
            or not integer(supply["measured_at_unix_ms"], 1, MAX_TIME_MS - 300_000)
            or not integer(supply["cpu_millicores"], 1, MAX_UNIT) or not integer(supply["ram_bytes"], 1, MAX_UNIT)
            or not matches(supply["signature_hmac_sha256"], DIGEST)):
        raise Rejected("invalid_supply")
    if supply["operator_id"] != key["operator_id"] or not hmac.compare_digest(
            sign_supply(supply, key["hmac_key_hex"]), supply["signature_hmac_sha256"]):
        raise Rejected("supply_signature_invalid")


def build_offer(supply, policy, key):
    check_policy(policy)
    check_supply(supply, key)
    cpu_available = max(0, supply["cpu_millicores"] - policy["idle_reserve_cpu_millicores"])
    ram_available = max(0, supply["ram_bytes"] - policy["idle_reserve_ram_bytes"])
    return {
        "version": 1, "scope": SCOPE,
        "offer_id": hashlib.sha256(canonical({"supply": supply, "policy": policy}).encode("utf-8")).hexdigest(),
        "service": SERVICE, "manifest_sha256": MANIFEST_SHA256,
        "slot_profile": {"vcpus": VCPUS, "millicores": MILLICORES_PER_SLOT, "guest_ram_bytes": GUEST_RAM_BYTES,
                         "cpu_ms": CPU_MS_PER_SLOT, "network": False, "guest_devices": [], "guest_disk": False},
        "arbitrary_workloads": "unavailable",
        "supply": {"operator_id": supply["operator_id"], "measurement": "operator_measured",
                   "measured_at_unix_ms": supply["measured_at_unix_ms"],
                   "cpu_millicores": supply["cpu_millicores"], "ram_bytes": supply["ram_bytes"]},
        "idle_reserve": {"cpu_millicores": policy["idle_reserve_cpu_millicores"],
                         "ram_bytes": policy["idle_reserve_ram_bytes"]},
        "sellable": {"cpu_millicores": cpu_available, "ram_bytes": ram_available,
                     "slots": min(cpu_available // MILLICORES_PER_SLOT, ram_available // GUEST_RAM_BYTES)},
        "expires_at_unix_ms": supply["measured_at_unix_ms"] + policy["supply_max_age_ms"],
        "max_hold_ms": policy["max_hold_ms"],
        "pricing": {"rate_tinybar_per_cpu_second": policy["rate_tinybar_per_cpu_second"],
                    "rate_tinybar_per_mib_second": policy["rate_tinybar_per_mib_second"],
                    "buyer_budget_tinybar": policy["buyer_budget_tinybar"],
                    "units": {"cpu": "cpu_milliseconds", "memory": "memory_byte_seconds"},
                    "rounding": "ceil_per_resource"},
        "payment": "not_executed",
    }


def offer_reason(offer, now):
    if now < offer["supply"]["measured_at_unix_ms"]:
        return "supply_in_future"
    if now >= offer["expires_at_unix_ms"]:
        return "supply_stale"
    if offer["sellable"]["slots"] < 1:
        return "no_sellable_capacity"
    return None


def quote(offer, slots, hold_ms):
    cpu_ms = slots * CPU_MS_PER_SLOT
    byte_milliseconds = slots * GUEST_RAM_BYTES * hold_ms
    byte_seconds = ceil_div(byte_milliseconds, 1000)
    pricing = offer["pricing"]
    cpu_charge = ceil_div(cpu_ms * int(pricing["rate_tinybar_per_cpu_second"]), 1000)
    memory_charge = ceil_div(byte_milliseconds * int(pricing["rate_tinybar_per_mib_second"]), 1000 * MIB)
    total = cpu_charge + memory_charge
    if total > MAX_TINYBAR:
        raise Rejected("price_out_of_range")
    return {"cpu_ms": cpu_ms, "memory_byte_seconds": byte_seconds, "cpu_charge_tinybar": cpu_charge,
            "memory_charge_tinybar": memory_charge, "total_tinybar": total}


def check_request(body):
    if isinstance(body, dict) and UNAVAILABLE_FIELDS & set(body):
        raise Rejected("workload_unavailable")
    envelope(body, REQUEST_FIELDS, "invalid_reservation_request")
    if body["service"] != SERVICE or body["manifest_sha256"] != MANIFEST_SHA256:
        raise Rejected("workload_unavailable")
    if (not matches(body["reservation_id"], ID) or not matches(body["buyer_id"], ID)
            or not matches(body["offer_id"], DIGEST) or not integer(body["slots"], 1, MAX_SLOTS)
            or not integer(body["hold_ms"], 1, WALL_LIMIT_MS) or not tinybar(body["max_cost_tinybar"])
            or not integer(body["deadline_unix_ms"], 1, MAX_TIME_MS)):
        raise Rejected("invalid_reservation_request")


def expire(db, now, reservation_id=None):
    db.execute("""UPDATE compute_resource_reservations SET state='expired', reason='hold_elapsed', ended_at_ms=expires_at_ms
                  WHERE state='reserved' AND expires_at_ms<=? AND (? IS NULL OR reservation_id=?)""",
               (now, reservation_id, reservation_id))


def usage(db, now):
    row = db.execute("""SELECT COALESCE(SUM(slots),0), COALESCE(SUM(millicores),0), COALESCE(SUM(ram_bytes),0)
                        FROM compute_resource_reservations WHERE state='reserved' AND expires_at_ms>?""",
                     (now,)).fetchone()
    return {"slots": row[0], "millicores": row[1], "ram_bytes": row[2]}


def free_slots(offer, used):
    return max(0, min((offer["sellable"]["cpu_millicores"] - used["millicores"]) // MILLICORES_PER_SLOT,
                      (offer["sellable"]["ram_bytes"] - used["ram_bytes"]) // GUEST_RAM_BYTES))


def find(db, reservation_id):
    row = db.execute("SELECT * FROM compute_resource_reservations WHERE reservation_id=?",
                     (reservation_id,)).fetchone()
    if row is None:
        raise Rejected("reservation_unknown")
    return row


def view(row, now=None):
    state, reason, ended = row["state"], row["reason"], row["ended_at_ms"]
    if now is not None and state == "reserved" and row["expires_at_ms"] <= now:
        state, reason, ended = "expired", "hold_elapsed", row["expires_at_ms"]
    request = json.loads(row["request_json"])
    return {
        "version": 1, "scope": SCOPE, "reservation_id": row["reservation_id"], "buyer_id": row["buyer_id"],
        "offer_id": row["offer_id"], "service": SERVICE, "manifest_sha256": MANIFEST_SHA256,
        "state": state, "reason": reason, "slots": row["slots"],
        "resources": {"vcpus": row["slots"] * VCPUS, "millicores": row["millicores"], "ram_bytes": row["ram_bytes"],
                      "network": False},
        "units": {"cpu_ms": row["cpu_ms"], "memory_byte_seconds": row["memory_byte_seconds"]},
        "charges": {"cpu_tinybar": str(row["cpu_charge_tinybar"]),
                    "memory_tinybar": str(row["memory_charge_tinybar"]),
                    "total_tinybar": str(row["total_tinybar"]),
                    "request_ceiling_tinybar": request["max_cost_tinybar"]},
        "reserved_at_unix_ms": row["reserved_at_ms"], "expires_at_unix_ms": row["expires_at_ms"],
        "ended_at_unix_ms": ended,
        "ledger": {"payment_executed": False, "realized_cost_tinybar": None},
    }


def reserve(db, offer, request, clock):
    check_request(request)
    if request["offer_id"] != offer["offer_id"]:
        raise Rejected("offer_mismatch")
    request_json = canonical(request)
    rid, buyer = request["reservation_id"], request["buyer_id"]
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = clock()
        expire(db, now)
        prior = db.execute("SELECT * FROM compute_resource_reservations WHERE reservation_id=?", (rid,)).fetchone()
        if prior is not None:
            if prior["buyer_id"] != buyer:
                raise Rejected("reservation_buyer_conflict")
            if prior["request_json"] != request_json:
                raise Rejected("reservation_conflict")
            return view(prior, now)
        reason = offer_reason(offer, now)
        if reason:
            raise Rejected(reason)
        slots, hold = request["slots"], request["hold_ms"]
        if hold > offer["max_hold_ms"]:
            raise Rejected("hold_time_ceiling")
        if now + hold > request["deadline_unix_ms"]:
            raise Rejected("insufficient_window")
        if now + hold > offer["expires_at_unix_ms"]:
            raise Rejected("supply_freshness_window")
        price = quote(offer, slots, hold)
        diagnostics = {"quote": {k: str(v) if k.endswith("tinybar") else v for k, v in price.items()}}
        if price["total_tinybar"] > int(request["max_cost_tinybar"]):
            raise Rejected("request_cost_ceiling", **diagnostics)
        spent = db.execute("SELECT COALESCE(SUM(total_tinybar),0) FROM compute_resource_reservations WHERE buyer_id=?",
                           (buyer,)).fetchone()[0]
        if spent + price["total_tinybar"] > int(offer["pricing"]["buyer_budget_tinybar"]):
            raise Rejected("buyer_budget_exhausted", committed_tinybar=str(spent), **diagnostics)
        used = usage(db, now)
        millicores, ram = slots * MILLICORES_PER_SLOT, slots * GUEST_RAM_BYTES
        if used["millicores"] + millicores > offer["sellable"]["cpu_millicores"]:
            raise Rejected("cpu_capacity_exhausted", active=used)
        if used["ram_bytes"] + ram > offer["sellable"]["ram_bytes"]:
            raise Rejected("ram_capacity_exhausted", active=used)
        db.execute("""INSERT INTO compute_resource_reservations
                      (reservation_id,buyer_id,offer_id,request_json,offer_json,state,reason,slots,millicores,
                       ram_bytes,cpu_ms,memory_byte_seconds,cpu_charge_tinybar,memory_charge_tinybar,total_tinybar,
                       reserved_at_ms,expires_at_ms)
                      VALUES (?,?,?,?,?,'reserved','capacity_reserved',?,?,?,?,?,?,?,?,?,?)""",
                   (rid, buyer, offer["offer_id"], request_json, canonical(offer), slots, millicores, ram,
                    price["cpu_ms"], price["memory_byte_seconds"], price["cpu_charge_tinybar"],
                    price["memory_charge_tinybar"], price["total_tinybar"], now, now + hold))
        return view(find(db, rid), now)


def owned(db, reservation_id, buyer_id):
    row = find(db, reservation_id)
    if row["buyer_id"] != buyer_id:
        raise Rejected("buyer_mismatch")
    return row


def release(db, reservation_id, buyer_id, clock):
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = clock()
        row = owned(db, reservation_id, buyer_id)
        if now < row["reserved_at_ms"]:
            raise Rejected("clock_regression")
        expire(db, now, reservation_id)
        db.execute("""UPDATE compute_resource_reservations SET state='released', reason='buyer_released', ended_at_ms=?
                      WHERE reservation_id=? AND state='reserved'""", (now, reservation_id))
        return view(find(db, reservation_id), now)


def readiness(offer, now, database=None):
    used = {"slots": 0, "millicores": 0, "ram_bytes": 0}
    if database is not None and Path(database).is_file():
        with closing(db_at(database, "ro")) as db:
            if db.execute("SELECT 1 FROM sqlite_schema WHERE name='compute_resource_reservations'").fetchone():
                used = usage(db, now)
    reason = offer_reason(offer, now)
    free = 0 if reason else free_slots(offer, used)
    if not reason and free == 0:
        reason = "capacity_exhausted"
    return {"version": 1, "scope": SCOPE, "state": "unavailable" if reason else "ready", "reason": reason,
            "offer_id": offer["offer_id"], "sellable": offer["sellable"], "active": used,
            "free_slots": free, "arbitrary_workloads": "unavailable",
            "network": False, "endpoint_exposed": False, "payment": "not_executed"}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture-now-ms", type=int, help="override the clock for a reproducible staging fixture")
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("readiness", "offer", "reserve"):
        command = commands.add_parser(action)
        if action == "reserve":
            command.add_argument("database")
        command.add_argument("supply")
        command.add_argument("owner_policy")
        command.add_argument("operator_key")
        if action == "reserve":
            command.add_argument("request")
        if action == "readiness":
            command.add_argument("--database")
    for action in ("view", "release"):
        command = commands.add_parser(action)
        command.add_argument("database")
        command.add_argument("reservation_id")
        command.add_argument("buyer_id")
    args = parser.parse_args(argv)

    def clock():
        return time.time_ns() // 1_000_000 if args.fixture_now_ms is None else args.fixture_now_ms

    try:
        if not integer(clock(), 1, MAX_TIME_MS - WALL_LIMIT_MS):
            raise Rejected("invalid_clock")
        action = args.action
        if action in ("readiness", "offer", "reserve"):
            offer = build_offer(read_input(args.supply), read_input(args.owner_policy), read_input(args.operator_key))
            if action == "readiness":
                report = readiness(offer, clock(), args.database)
                print(canonical(report))
                return int(report["state"] != "ready")
            if action == "offer":
                reason = offer_reason(offer, clock())
                print(canonical({**offer, "state": "unavailable" if reason else "eligible", "reason": reason}))
                return int(reason is not None)
            request = read_input(args.request)
            check_request(request)
            with closing(db_at(args.database, "rwc")) as db:
                db.executescript(SCHEMA)
                report = reserve(db, offer, request, clock)
        else:
            if not matches(args.reservation_id, ID) or not matches(args.buyer_id, ID):
                raise Rejected("invalid_identity")
            with closing(db_at(args.database, "ro" if action == "view" else "rw")) as db:
                if action == "view":
                    report = view(owned(db, args.reservation_id, args.buyer_id), clock())
                else:
                    report = release(db, args.reservation_id, args.buyer_id, clock)
        print(canonical(report))
        return 0
    except Rejected as error:
        print(canonical({"scope": SCOPE, "state": "rejected", "reason": str(error), **error.details}))
        return 1
    except (OSError, sqlite3.Error, ValueError, RecursionError):
        print(canonical({"scope": SCOPE, "state": "rejected", "reason": "local_input_or_database_unavailable"}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
