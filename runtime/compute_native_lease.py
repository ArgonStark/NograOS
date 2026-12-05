#!/usr/bin/env python3
"""Consume one staged lease for private native compute QA, or read its evidence."""

import argparse
from contextlib import closing
import hashlib
import json
import sqlite3
import time

from compute_lease import (
    DIGEST, ID, MANIFEST_SHA256, SCOPE, SERVICE, WALL_LIMIT_MS, Rejected, advance, canonical,
    check_request, db_at, expire_leases, find_lease, lease_view, matches, native_attempt, probe_report,
    record_completion, record_start,
)
from compute_probe import run_probe, verified_probe


NATIVE_SCHEMA = """
CREATE TABLE IF NOT EXISTS compute_native_attempts (
    lease_id TEXT PRIMARY KEY NOT NULL REFERENCES compute_leases(lease_id),
    binary_sha256 TEXT NOT NULL,
    proof_json TEXT,
    proof_sha256 TEXT,
    CHECK((proof_json IS NULL) = (proof_sha256 IS NULL))
);
"""


def unix_ms():
    return time.time_ns() // 1_000_000


def digest(raw):
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def proof_record(row, binary_sha256, report, ended_at):
    return {
        "version": 1, "scope": "private_native_qa", "lease_id": row["lease_id"], "offer_id": row["offer_id"],
        "service": SERVICE, "manifest_sha256": MANIFEST_SHA256, "binary_sha256": binary_sha256,
        "request_sha256": digest(row["request_json"]), "deadline_unix_ms": row["requested_deadline_ms"],
        "started_at_unix_ms": row["started_at_ms"], "run_deadline_unix_ms": row["run_deadline_ms"],
        "completed_at_unix_ms": ended_at, "report": report,
    }


def read_view(db, lease_id):
    with db:
        db.execute("BEGIN")
        row = find_lease(db, lease_id)
        attempt = native_attempt(db, lease_id)
        saved = lease_view(row)
        offer = json.loads(row["offer_json"])
        native = None
        if attempt is not None:
            if row["state"] == "completed":
                probe_report(saved["result"], saved["seed"])
                proof = proof_record(row, attempt["binary_sha256"], saved["result"], row["ended_at_ms"])
                raw = canonical(proof)
                if attempt["proof_json"] != raw or attempt["proof_sha256"] != digest(raw):
                    raise Rejected("native_evidence_inconsistent")
            elif attempt["proof_json"] is not None or saved["result"] is not None:
                raise Rejected("native_evidence_inconsistent")
            else:
                proof = None
            native = {"binary_sha256": attempt["binary_sha256"], "proof": proof,
                      "proof_sha256": attempt["proof_sha256"]}
        return {
            "schema": "compute_lease_view_v1", "scope": "private_native_qa", "native": native,
            "offer": {key: offer[key] for key in ("observed_cpu_ns", "observed_wall_ns", "observed_at_unix_ms",
                                                  "vcpus", "guest_ram_bytes", "worker_cpu_limit_ns", "wall_limit_ms")},
            **{key: saved[key] for key in (
                "lease_id", "offer_id", "service", "manifest_sha256", "state", "reason",
                "offer_expires_at_unix_ms", "deadline_unix_ms", "reserved_at_unix_ms", "started_at_unix_ms",
                "run_deadline_unix_ms", "ended_at_unix_ms", "guard", "ledger",
            )},
        }


def check_pin(view, binary_sha256):
    native = view["native"]
    if native is not None and native["binary_sha256"] != binary_sha256:
        raise Rejected("native_binary_conflict")


def claim_native(db, lease_id, binary_sha256, clock, monotonic):
    db.executescript(NATIVE_SCHEMA)
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = clock()
        deadline = monotonic() + WALL_LIMIT_MS / 1000
        expire_leases(db, now, lease_id)
        row = find_lease(db, lease_id)
        if row["state"] != "reserved":
            return None
        if now < row["reserved_at_ms"]:
            raise Rejected("clock_regression")
        request = json.loads(row["request_json"])
        check_request(request)
        if (request["lease_id"] != lease_id or request["offer_id"] != row["offer_id"]
                or request["deadline_unix_ms"] != row["requested_deadline_ms"]):
            raise Rejected("native_lease_mismatch")
        db.execute("INSERT INTO compute_native_attempts (lease_id,binary_sha256) VALUES (?,?)",
                   (lease_id, binary_sha256))
        record_start(db, lease_id, now)
        return request["seed"], now, now + WALL_LIMIT_MS, deadline


def finalize_native(db, lease_id, clock, report, failure, monotonic, deadline):
    with db:
        db.execute("BEGIN IMMEDIATE")
        now = clock()
        row = find_lease(db, lease_id)
        if row["state"] != "running":
            return
        attempt = native_attempt(db, lease_id)
        if attempt is None:
            raise Rejected("native_lease_mismatch")
        if now < row["started_at_ms"]:
            failure = "clock_regression"
            now = row["started_at_ms"]
        if failure is None and (now >= row["run_deadline_ms"] or monotonic() >= deadline):
            failure = "completion_deadline_elapsed"
        request = json.loads(row["request_json"])
        if failure is None:
            try:
                probe_report(report, request["seed"])
                completion = {"version": 1, "scope": SCOPE, "lease_id": lease_id,
                              "offer_id": row["offer_id"], "seed": request["seed"], "report": report}
                record_completion(db, row, now, completion)
            except Rejected as error:
                failure = str(error)
        if failure is not None:
            db.execute("UPDATE compute_leases SET state='worker_lost',reason=?,ended_at_ms=? WHERE lease_id=?",
                       (failure, now, lease_id))
        else:
            proof = canonical(proof_record(row, attempt["binary_sha256"], report, now))
            db.execute("UPDATE compute_native_attempts SET proof_json=?,proof_sha256=? WHERE lease_id=?",
                       (proof, digest(proof), lease_id))


def run_lease(db, lease_id, directory, binary_sha256, *, prepare=verified_probe, execute=run_probe,
              clock=unix_ms, monotonic=time.monotonic):
    if not matches(binary_sha256, DIGEST):
        raise Rejected("invalid_probe_pin")
    advance(db, "recover", lease_id, clock)
    existing = read_view(db, lease_id)
    check_pin(existing, binary_sha256)
    if existing["state"] != "reserved":
        return existing
    with prepare(directory, binary_sha256) as image:
        claim = claim_native(db, lease_id, binary_sha256, clock, monotonic)
        if claim is None:
            existing = read_view(db, lease_id)
            check_pin(existing, binary_sha256)
            return existing
        seed, started_at, wall_deadline, monotonic_deadline = claim
        report = failure = None
        deadline = monotonic_deadline
        try:
            now = clock()
            if now < started_at:
                raise Rejected("clock_regression")
            deadline = min(monotonic_deadline, monotonic() + (wall_deadline - now) / 1000)
            if monotonic() >= deadline:
                raise Rejected("probe_timeout")
            report = execute(image, seed, deadline)
        except Rejected as error:
            failure = str(error)
        finalize_native(db, lease_id, clock, report, failure, monotonic, deadline)
    return read_view(db, lease_id)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("run", "view", "recover"):
        command = commands.add_parser(action)
        command.add_argument("database")
        command.add_argument("lease_id")
        if action == "run":
            command.add_argument("--probe-dir", required=True)
            command.add_argument("--binary-sha256", required=True)
    args = parser.parse_args(argv)
    try:
        if not matches(args.lease_id, ID):
            raise Rejected("invalid_lease_id")
        with closing(db_at(args.database, "ro" if args.action == "view" else "rw")) as db:
            if args.action == "run":
                result = run_lease(db, args.lease_id, args.probe_dir, args.binary_sha256)
            else:
                if args.action == "recover":
                    advance(db, "recover", args.lease_id, unix_ms)
                result = read_view(db, args.lease_id)
        print(canonical(result))
        if args.action == "run":
            return int(result["native"] is None or result["state"] not in ("running", "completed"))
        return 0
    except Rejected as error:
        print(canonical({"scope": "private_native_qa", "state": "rejected", "reason": str(error)}))
        return 1
    except (OSError, sqlite3.Error, ValueError):
        print(canonical({"scope": "private_native_qa", "state": "unavailable", "reason": "local_journal_unavailable"}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
