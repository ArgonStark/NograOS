#!/usr/bin/env python3
"""Project a fixed compute offer and journal one staging lease. Local JSON and SQLite only."""

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import time


SCOPE = "staging_fixture"
SERVICE = "compute.sum32.v1"
PROBE_REVISION = "939d57cd416d95d4d7153e52e16472c047417af9"
MANIFEST_SHA256 = "2fe1037d3bfe53f43f482bf16f6865b34bb157e259e59cf23a59b07fb6648e89"
CPU_LIMIT_NS = 1_000_000_000
WALL_LIMIT_MS = 3000
VCPUS = 1
GUEST_RAM_BYTES = 16_384
MAX_TIME_MS = 253_402_300_799_999
MAX_TINYBAR = 2**63 - 1
MAX_SEED = 2**32 - 1
SUM_OFFSET = 16_777_216 * 16_777_217 // 2
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
DIGEST = re.compile(r"[0-9a-f]{64}")
TINYBAR = re.compile(r"[1-9][0-9]{0,18}")

SCHEMA = """
CREATE TABLE IF NOT EXISTS compute_leases (
    lease_id TEXT PRIMARY KEY NOT NULL,
    offer_id TEXT UNIQUE NOT NULL,
    request_json TEXT NOT NULL,
    offer_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','running','completed','expired','worker_lost')),
    reason TEXT NOT NULL,
    offer_expires_ms INTEGER NOT NULL,
    requested_deadline_ms INTEGER NOT NULL,
    reserved_at_ms INTEGER NOT NULL,
    started_at_ms INTEGER,
    run_deadline_ms INTEGER,
    ended_at_ms INTEGER,
    completion_json TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS compute_single_active_lease ON compute_leases ((1))
WHERE state IN ('reserved','running');
"""


class Rejected(ValueError):
    def __init__(self, reason, **details):
        super().__init__(reason)
        self.details = details


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def strict_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise Rejected("ambiguous_json")
    return obj


def read_input(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise Rejected("invalid_local_file")
        raw = file.read(16 * 1024 + 1)
    if len(raw) > 16 * 1024:
        raise Rejected("invalid_local_file")
    return json.loads(raw.decode("utf-8"), object_pairs_hook=strict_object)


def integer(value, low, high):
    return type(value) is int and low <= value <= high


def tinybar(value):
    return matches(value, TINYBAR) and int(value) <= MAX_TINYBAR


def matches(value, pattern):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def envelope(value, fields, reason):
    if (not isinstance(value, dict) or set(value) != {"version", "scope", *fields}
            or not integer(value["version"], 1, 1) or value["scope"] != SCOPE):
        raise Rejected(reason)


def check_probe_measurement(report):
    if (not isinstance(report, dict) or set(report) != {
            "status", "scope", "service", "manifest_sha256", "result_u32", "worker_cpu_ns", "wall_ns"}
            or report["status"] != "completed" or report["scope"] != "local_vm_probe"
            or report["service"] != SERVICE or report["manifest_sha256"] != MANIFEST_SHA256
            or not integer(report["result_u32"], 0, MAX_SEED)
            or not integer(report["worker_cpu_ns"], 1, CPU_LIMIT_NS)
            or not integer(report["wall_ns"], report["worker_cpu_ns"], WALL_LIMIT_MS * 1_000_000)):
        raise Rejected("invalid_probe_report")


def probe_report(report, seed):
    check_probe_measurement(report)
    if report["result_u32"] != ((seed + SUM_OFFSET) & MAX_SEED):
        raise Rejected("invalid_probe_report")


def cost_tinybar(cpu_ns, rate):
    return str((cpu_ns * int(rate) + 999_999_999) // 1_000_000_000)


def build_offer(observation, policy):
    envelope(observation, {"probe_revision", "observed_at_unix_ms", "seed", "report"}, "invalid_observation")
    envelope(policy, {"rate_tinybar_per_cpu_second", "max_cost_tinybar", "offer_ttl_ms"}, "invalid_owner_policy")
    observed_at = observation["observed_at_unix_ms"]
    seed = observation["seed"]
    if (observation["probe_revision"] != PROBE_REVISION or not integer(seed, 0, MAX_SEED)
            or not integer(observed_at, 1, MAX_TIME_MS - 300_000)):
        raise Rejected("invalid_observation")
    report = observation["report"]
    probe_report(report, seed)
    rate = policy["rate_tinybar_per_cpu_second"]
    if (not tinybar(rate) or not tinybar(policy["max_cost_tinybar"])
            or not integer(policy["offer_ttl_ms"], 1, 300_000)):
        raise Rejected("invalid_owner_policy")
    bound_inputs = canonical({"observation": observation, "policy": policy})
    return {
        "version": 1, "scope": SCOPE,
        "offer_id": hashlib.sha256(bound_inputs.encode("utf-8")).hexdigest(),
        "service": SERVICE, "manifest_sha256": MANIFEST_SHA256,
        "slots": 1, "vcpus": VCPUS, "guest_ram_bytes": GUEST_RAM_BYTES, "network": False,
        "worker_cpu_limit_ns": CPU_LIMIT_NS, "wall_limit_ms": WALL_LIMIT_MS,
        "observed_at_unix_ms": observed_at, "expires_at_unix_ms": observed_at + policy["offer_ttl_ms"],
        "probe_revision": PROBE_REVISION, "observed_cpu_ns": report["worker_cpu_ns"], "observed_wall_ns": report["wall_ns"],
        "pricing": {
            "rate_tinybar_per_cpu_second": rate,
            "estimated_cost_tinybar": cost_tinybar(report["worker_cpu_ns"], rate),
            "maximum_cost_tinybar": cost_tinybar(CPU_LIMIT_NS, rate),
            "owner_ceiling_tinybar": policy["max_cost_tinybar"],
        },
    }


def offer_reason(offer, now):
    if now < offer["observed_at_unix_ms"]:
        return "observation_in_future"
    if now >= offer["expires_at_unix_ms"]:
        return "offer_expired"
    pricing = offer["pricing"]
    if int(pricing["maximum_cost_tinybar"]) > int(pricing["owner_ceiling_tinybar"]):
        return "owner_cost_ceiling"
    return None


def check_request(body):
    envelope(body, {"lease_id", "offer_id", "service", "manifest_sha256", "seed",
                    "max_cost_tinybar", "deadline_unix_ms"}, "invalid_lease_request")
    if body["service"] != SERVICE or body["manifest_sha256"] != MANIFEST_SHA256:
        raise Rejected("unsupported_profile")
    if (not matches(body["lease_id"], ID) or not matches(body["offer_id"], DIGEST)
            or not integer(body["seed"], 0, MAX_SEED) or not tinybar(body["max_cost_tinybar"])
            or not integer(body["deadline_unix_ms"], 1, MAX_TIME_MS)):
        raise Rejected("invalid_lease_request")


def check_completion(body):
    envelope(body, {"lease_id", "offer_id", "seed", "report"}, "invalid_completion")
    if (not matches(body["lease_id"], ID) or not matches(body["offer_id"], DIGEST)
            or not integer(body["seed"], 0, MAX_SEED)):
        raise Rejected("invalid_completion")
    probe_report(body["report"], body["seed"])


def db_at(path, mode):
    db = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=" + mode, uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    return db


def find_lease(db, lease_id):
    row = db.execute("SELECT * FROM compute_leases WHERE lease_id=?", (lease_id,)).fetchone()
    if row is None:
        raise Rejected("lease_unknown")
    return row


def native_attempt(db, lease_id):
    if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='compute_native_attempts' AND type='table'").fetchone():
        return None
    return db.execute("SELECT * FROM compute_native_attempts WHERE lease_id=?", (lease_id,)).fetchone()


def lease_view(row, *, start_authorized=False):
    request, offer = json.loads(row["request_json"]), json.loads(row["offer_json"])
    pricing = offer["pricing"]
    result = json.loads(row["completion_json"])["report"] if row["completion_json"] is not None else None
    metered = cost_tinybar(result["worker_cpu_ns"], pricing["rate_tinybar_per_cpu_second"]) if result else None
    return {
        "version": 1, "scope": SCOPE, "lease_id": row["lease_id"], "offer_id": row["offer_id"],
        "service": request["service"], "manifest_sha256": request["manifest_sha256"], "seed": request["seed"],
        "state": row["state"], "reason": row["reason"], "start_authorized": start_authorized,
        "offer_expires_at_unix_ms": row["offer_expires_ms"], "deadline_unix_ms": row["requested_deadline_ms"],
        "reserved_at_unix_ms": row["reserved_at_ms"], "started_at_unix_ms": row["started_at_ms"],
        "run_deadline_unix_ms": row["run_deadline_ms"], "ended_at_unix_ms": row["ended_at_ms"],
        "guard": {"decision": "approved", "request_ceiling_tinybar": request["max_cost_tinybar"], **pricing},
        "ledger": {"estimated_cost_tinybar": pricing["estimated_cost_tinybar"],
                   "metered_cost_estimate_tinybar": metered, "realized_cost_tinybar": None},
        "result": result,
    }


def expire_leases(db, now, lease_id=None):
    db.execute("""UPDATE compute_leases SET state='expired', reason='start_window_elapsed', ended_at_ms=?
                  WHERE state='reserved' AND (offer_expires_ms<=? OR requested_deadline_ms<?)
                  AND (? IS NULL OR lease_id=?)""", (now, now, now + WALL_LIMIT_MS, lease_id, lease_id))
    db.execute("""UPDATE compute_leases SET state='worker_lost', reason='completion_deadline_elapsed', ended_at_ms=?
                  WHERE state='running' AND run_deadline_ms<=?
                  AND (? IS NULL OR lease_id=?)""", (now, now, lease_id, lease_id))


def guard_reason(offer, request, now):
    reason = offer_reason(offer, now)
    if reason:
        return reason
    if int(offer["pricing"]["maximum_cost_tinybar"]) > int(request["max_cost_tinybar"]):
        return "request_cost_ceiling"
    if now + WALL_LIMIT_MS > request["deadline_unix_ms"]:
        return "insufficient_start_window"
    return None


def reserve(db, offer, request, clock):
    if request["offer_id"] != offer["offer_id"]:
        raise Rejected("offer_mismatch")
    request_json = canonical(request)
    lease_id = request["lease_id"]
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = clock()
        expire_leases(db, now)
        prior = db.execute("SELECT * FROM compute_leases WHERE lease_id=?", (lease_id,)).fetchone()
        if prior is not None:
            if prior["request_json"] != request_json:
                raise Rejected("lease_conflict")
            return lease_view(prior)
        reason = guard_reason(offer, request, now)
        if reason:
            raise Rejected(reason, guard={"decision": "denied", "request_ceiling_tinybar": request["max_cost_tinybar"],
                                          **offer["pricing"]})
        if db.execute("SELECT 1 FROM compute_leases WHERE offer_id=?", (offer["offer_id"],)).fetchone():
            raise Rejected("offer_already_reserved")
        if db.execute("SELECT 1 FROM compute_leases WHERE state IN ('reserved','running')").fetchone():
            raise Rejected("slot_busy")
        db.execute("""INSERT INTO compute_leases
                      (lease_id,offer_id,request_json,offer_json,state,reason,offer_expires_ms,
                       requested_deadline_ms,reserved_at_ms)
                      VALUES (?,?,?,?,'reserved','capacity_reserved',?,?,?)""",
                   (lease_id, offer["offer_id"], request_json, canonical(offer), offer["expires_at_unix_ms"],
                    request["deadline_unix_ms"], now))
        return lease_view(find_lease(db, lease_id))


def record_start(db, lease_id, now):
    db.execute("""UPDATE compute_leases SET state='running',reason='started',started_at_ms=?,run_deadline_ms=?
                  WHERE lease_id=?""", (now, now + WALL_LIMIT_MS, lease_id))


def record_completion(db, row, now, completion):
    max_observed_wall_ns = (now - row["started_at_ms"] + 1) * 1_000_000
    if completion["report"]["wall_ns"] > max_observed_wall_ns:
        raise Rejected("completion_time_mismatch")
    db.execute("""UPDATE compute_leases SET state='completed',reason='probe_result_verified',
                  ended_at_ms=?,completion_json=? WHERE lease_id=?""", (now, canonical(completion), row["lease_id"]))


def advance(db, action, lease_id, clock, completion=None):
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = clock()
        row = find_lease(db, lease_id)
        if action in ("finish", "disconnect") and native_attempt(db, lease_id) is not None:
            raise Rejected("native_lease_owned")
        latest = row["ended_at_ms"] or row["started_at_ms"] or row["reserved_at_ms"]
        if now < latest:
            raise Rejected("clock_regression")
        expire_leases(db, now, lease_id)
        row = find_lease(db, lease_id)
        state = row["state"]
        start_authorized = action == "start" and state == "reserved"
        if start_authorized:
            record_start(db, lease_id, now)
        elif action == "disconnect" and state == "running":
            db.execute("""UPDATE compute_leases SET state='worker_lost',reason='worker_disconnected',ended_at_ms=?
                          WHERE lease_id=?""", (now, lease_id))
        elif action == "disconnect" and state not in ("expired", "worker_lost"):
            raise Rejected("lease_not_running")
        elif action == "finish":
            request = json.loads(row["request_json"])
            if completion["offer_id"] != row["offer_id"] or completion["seed"] != request["seed"]:
                raise Rejected("completion_conflict")
            result = canonical(completion)
            if state == "completed" and row["completion_json"] != result:
                raise Rejected("completion_conflict")
            if state == "reserved":
                raise Rejected("lease_not_running")
            if state == "running":
                record_completion(db, row, now, completion)
        return lease_view(find_lease(db, lease_id), start_authorized=start_authorized)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture-now-ms", type=int, help="override the clock for a reproducible staging fixture")
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("offer", "reserve"):
        command = commands.add_parser(action)
        if action == "reserve":
            command.add_argument("database")
        command.add_argument("observation")
        command.add_argument("owner_policy")
        if action == "reserve":
            command.add_argument("request")
    for action in ("status", "start", "finish", "disconnect", "recover"):
        command = commands.add_parser(action)
        command.add_argument("database")
        command.add_argument("completion" if action == "finish" else "lease_id")
    args = parser.parse_args(argv)

    def clock():
        return time.time_ns() // 1_000_000 if args.fixture_now_ms is None else args.fixture_now_ms

    try:
        if not integer(clock(), 1, MAX_TIME_MS - WALL_LIMIT_MS):
            raise Rejected("invalid_clock")
        action = args.action
        if action in ("offer", "reserve"):
            offer = build_offer(read_input(args.observation), read_input(args.owner_policy))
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
            completion = read_input(args.completion) if action == "finish" else None
            if action == "finish":
                check_completion(completion)
            lease_id = completion["lease_id"] if completion is not None else args.lease_id
            if not matches(lease_id, ID):
                raise Rejected("invalid_lease_id")
            with closing(db_at(args.database, "ro" if action == "status" else "rw")) as db:
                report = lease_view(find_lease(db, lease_id)) if action == "status" else advance(
                    db, action, lease_id, clock, completion)
        print(canonical(report))
        return int(action in ("start", "finish") and report["state"] in ("expired", "worker_lost"))
    except Rejected as error:
        print(canonical({"scope": SCOPE, "state": "rejected", "reason": str(error), **error.details}))
        return 1
    except (OSError, sqlite3.Error, ValueError, RecursionError):
        print(canonical({"scope": SCOPE, "state": "rejected", "reason": "local_input_or_database_unavailable"}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
