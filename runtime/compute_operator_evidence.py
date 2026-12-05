#!/usr/bin/env python3
"""Project private native lease views into the read-only market operator report."""

from collections import Counter
import sys

from compute_lease import (
    CPU_LIMIT_NS, DIGEST, GUEST_RAM_BYTES, ID, MANIFEST_SHA256, MAX_TIME_MS, SERVICE, VCPUS, WALL_LIMIT_MS, Rejected, canonical,
    check_probe_measurement, cost_tinybar, integer, matches, read_input, tinybar,
)
from compute_native_lease import digest, unix_ms


MAX_LEASES = 5
FIXED_PROFILE = {"service_id": SERVICE, "slots": 1, "vcpus": VCPUS, "guest_ram_bytes": GUEST_RAM_BYTES,
                 "worker_cpu_limit_ns": CPU_LIMIT_NS, "wall_limit_ms": WALL_LIMIT_MS,
                 "guest_network": False, "guest_devices": 0}
SOURCES = {"fixture", "kvm_operator_archive"}
STATES = {"reserved", "running", "completed", "expired", "worker_lost"}
FIELDS = {"source", "lease_id", "approved_binary_sha256", "observed_at_unix_ms", "view"}
PROOF_FIELDS = {"version", "scope", "lease_id", "offer_id", "service", "manifest_sha256", "binary_sha256",
                "request_sha256", "deadline_unix_ms", "started_at_unix_ms", "run_deadline_unix_ms",
                "completed_at_unix_ms", "report"}
GUARD_FIELDS = {"decision", "request_ceiling_tinybar", "owner_ceiling_tinybar", "rate_tinybar_per_cpu_second",
                "estimated_cost_tinybar", "maximum_cost_tinybar"}
LEDGER_FIELDS = {"estimated_cost_tinybar", "metered_cost_estimate_tinybar", "realized_cost_tinybar"}


def fixed_output(status, reason, leases=None):
    return {"version": 1, "scope": "private_compute_qa", "status": status, "reason": reason,
            "profile": FIXED_PROFILE, "purchase_enabled": False, "start_authorized": False,
            "realized_cost_tinybar": None, "leases": [] if leases is None else leases}


def failure(index, source, reason):
    return {"index": index, "source": source, "status": "error", "reason": reason, "replay": "blocked",
            "proof": {"state": "expired" if reason == "proof_expired" else "unverified", "digest_verified": False}}


def unix(value):
    return integer(value, 1, MAX_TIME_MS)


def read_window(view, captured):
    offer = view.get("offer")
    state = view.get("state")
    if (not isinstance(offer, dict) or not isinstance(state, str) or state not in STATES
            or any(not integer(offer.get(key), FIXED_PROFILE[key], FIXED_PROFILE[key])
                   for key in ("vcpus", "guest_ram_bytes", "worker_cpu_limit_ns", "wall_limit_ms"))):
        raise Rejected("invalid_fixed_profile")

    observed = offer.get("observed_at_unix_ms")
    expires, deadline, reserved, start, run_deadline, ended = (view.get(key + "_unix_ms") for key in (
        "offer_expires_at", "deadline", "reserved_at", "started_at", "run_deadline", "ended_at"))
    if (not all(map(unix, (observed, expires, deadline, reserved))) or not observed <= reserved < expires
            or expires - observed > 300_000 or reserved > captured or reserved + WALL_LIMIT_MS > deadline):
        raise Rejected("invalid_lease_window")
    if state in ("running", "completed", "worker_lost"):
        if (not unix(start) or not unix(run_deadline) or not reserved <= start < expires or start > captured
                or run_deadline != start + WALL_LIMIT_MS or run_deadline > deadline):
            raise Rejected("invalid_lease_window")
    elif start is not None or run_deadline is not None:
        raise Rejected("invalid_lease_window")
    if state in ("completed", "expired", "worker_lost"):
        if not unix(ended) or not (start or reserved) <= ended <= captured:
            raise Rejected("invalid_lease_window")
        if state == "expired" and ended < expires and ended + WALL_LIMIT_MS <= deadline:
            raise Rejected("invalid_lease_window")
    elif ended is not None:
        raise Rejected("invalid_lease_window")
    return state, offer, expires, deadline, start, run_deadline, ended


def validate_proof(view, pin, state, deadline, start, run_deadline, ended):
    native = view.get("native")
    if native is None and state != "completed":
        return None
    if native is None:
        raise Rejected("native_proof_missing")
    if not isinstance(native, dict) or set(native) != {"binary_sha256", "proof", "proof_sha256"}:
        raise Rejected("invalid_native_proof")
    if native["binary_sha256"] != pin:
        raise Rejected("binary_pin_mismatch")
    proof, checksum = native["proof"], native["proof_sha256"]
    if state != "completed":
        if state == "reserved" or proof is not None or checksum is not None:
            raise Rejected("unexpected_native_proof")
        return None
    if proof is None or checksum is None:
        raise Rejected("native_proof_missing")
    if not isinstance(proof, dict) or set(proof) != PROOF_FIELDS or not matches(checksum, DIGEST):
        raise Rejected("invalid_native_proof")
    if proof["lease_id"] != view["lease_id"] or proof["offer_id"] != view["offer_id"]:
        raise Rejected("lease_identity_mismatch")
    try:
        actual = digest(canonical(proof))
    except (ValueError, RecursionError) as error:
        raise Rejected("invalid_native_proof") from error
    if actual != checksum:
        raise Rejected("proof_digest_mismatch")
    if (not integer(proof["version"], 1, 1) or proof["scope"] != "private_native_qa" or proof["service"] != SERVICE
            or proof["manifest_sha256"] != MANIFEST_SHA256 or proof["binary_sha256"] != pin
            or not matches(proof["request_sha256"], DIGEST)):
        raise Rejected("invalid_native_proof")
    if any(not unix(proof[key]) or proof[key] != value for key, value in (
            ("deadline_unix_ms", deadline), ("started_at_unix_ms", start),
            ("run_deadline_unix_ms", run_deadline), ("completed_at_unix_ms", ended))):
        raise Rejected("proof_deadline_mismatch")
    if ended >= run_deadline:
        raise Rejected("proof_expired")
    measurement = proof["report"]
    check_probe_measurement(measurement)
    if measurement["wall_ns"] > (ended - start + 1) * 1_000_000:
        raise Rejected("proof_time_mismatch")
    return {"cpu_ns": measurement["worker_cpu_ns"], "wall_ns": measurement["wall_ns"]}


def project_costs(view, offer, measurement):
    guard, ledger = view.get("guard"), view.get("ledger")
    cpu, wall = offer.get("observed_cpu_ns"), offer.get("observed_wall_ns")
    if (not isinstance(guard, dict) or set(guard) != GUARD_FIELDS or guard["decision"] != "approved"
            or not all(tinybar(guard[key]) for key in GUARD_FIELDS - {"decision"})
            or not isinstance(ledger, dict) or set(ledger) != LEDGER_FIELDS or ledger["realized_cost_tinybar"] is not None
            or not integer(cpu, 1, CPU_LIMIT_NS) or not integer(wall, cpu, WALL_LIMIT_MS * 1_000_000)):
        raise Rejected("invalid_compute_estimate")
    rate = guard["rate_tinybar_per_cpu_second"]
    estimate = cost_tinybar(cpu, rate)
    maximum = cost_tinybar(CPU_LIMIT_NS, rate)
    metered = cost_tinybar(measurement["cpu_ns"], rate) if measurement else None
    if (estimate != guard["estimated_cost_tinybar"] or estimate != ledger["estimated_cost_tinybar"]
            or maximum != guard["maximum_cost_tinybar"] or metered != ledger["metered_cost_estimate_tinybar"]
            or int(maximum) > min(int(guard["owner_ceiling_tinybar"]), int(guard["request_ceiling_tinybar"]))):
        raise Rejected("compute_estimate_mismatch")
    return {"rate_tinybar_per_cpu_second": rate, "reservation_estimate_tinybar": estimate, "metered_estimate_tinybar": metered,
            "maximum_exposure_tinybar": maximum, "realized_cost_tinybar": None}


def project_lease(entry, index, now):
    if not isinstance(entry, dict) or set(entry) != FIELDS:
        raise Rejected("invalid_lease_observation")
    lease_id, captured, pin, view = (entry[key] for key in (
        "lease_id", "observed_at_unix_ms", "approved_binary_sha256", "view"))
    if (not unix(captured) or captured > now or not matches(pin, DIGEST) or not isinstance(view, dict)
            or not matches(lease_id, ID)):
        raise Rejected("invalid_lease_observation")
    if view.get("schema") != "compute_lease_view_v1" or view.get("scope") != "private_native_qa":
        if view.get("scope") == "private_native_qa" and view.get("state") == "rejected":
            if view.get("reason") in ("lease_unknown", "native_evidence_inconsistent"):
                raise Rejected(view["reason"])
        raise Rejected("native_view_unavailable")
    if view.get("lease_id") != lease_id or not matches(view.get("offer_id"), DIGEST):
        raise Rejected("lease_identity_mismatch")
    if view.get("service") != SERVICE or view.get("manifest_sha256") != MANIFEST_SHA256:
        raise Rejected("invalid_fixed_profile")
    state, offer, expires, deadline, start, run_deadline, ended = read_window(view, captured)
    measurement = validate_proof(view, pin, state, deadline, start, run_deadline, ended)
    cost = project_costs(view, offer, measurement)
    capacity = "closed"
    if state == "completed":
        status, reason, replay = "present", "committed_native_proof", "saved_result_only"
    elif state == "worker_lost":
        status, reason, replay = "unavailable", "worker_lost", "terminal_no_restart"
    elif state == "expired" or (state == "reserved" and (now >= expires or now + WALL_LIMIT_MS > deadline)):
        status, reason, replay = "expired", "capacity_expired", "no_start"
        capacity = "expired"
    elif state == "running" and now >= run_deadline:
        status, reason, replay = "expired", "run_deadline_elapsed", "recover_original_lease"
    elif state == "running":
        status, reason, replay = "present", "running_observed", "no_second_start"
    else:
        status, reason, replay = "present", "reservation_observed", "original_lease_only"
        capacity = "reserved_window_open"
    return {"index": index, "source": entry["source"], "status": status, "reason": reason, "state": state,
            "capacity": capacity, "replay": replay, "timing": measurement, "cost": cost,
            "proof": {"state": "verified" if measurement else "absent", "digest_verified": measurement is not None}}


def offer_id(entry):
    view = entry.get("view") if isinstance(entry, dict) else None
    return view.get("offer_id") if isinstance(view, dict) else None


def project_archive(archive, now):
    if (not isinstance(archive, dict) or set(archive) != {"version", "leases"} or not integer(archive["version"], 1, 1)
            or not isinstance(archive["leases"], list) or len(archive["leases"]) > MAX_LEASES):
        raise Rejected("invalid_compute_archive")
    entries = archive["leases"]
    if not entries:
        return fixed_output("missing", "no_compute_evidence")
    lease_ids = Counter(entry["lease_id"] for entry in entries if isinstance(entry, dict) and matches(entry.get("lease_id"), ID))
    offer_ids = Counter(value for entry in entries if matches(value := offer_id(entry), DIGEST))
    leases = []
    for index, entry in enumerate(entries, 1):
        source = entry.get("source") if isinstance(entry, dict) else None
        if not isinstance(source, str) or source not in SOURCES:
            leases.append(failure(index, "unknown", "invalid_compute_source"))
            continue
        lease_id, bound_offer = entry.get("lease_id"), offer_id(entry)
        if ((matches(lease_id, ID) and lease_ids[lease_id] > 1) or
                (matches(bound_offer, DIGEST) and offer_ids[bound_offer] > 1)):
            leases.append(failure(index, source, "duplicate_lease_identity"))
            continue
        try:
            leases.append(project_lease(entry, index, now))
        except Rejected as error:
            leases.append(failure(index, source, str(error)))
    return fixed_output("error" if any(lease["status"] == "error" for lease in leases) else "present",
                        "compute_archive_projected", leases)


def main(argv):
    try:
        if len(argv) != 1:
            raise Rejected("invalid_compute_archive")
        result = project_archive(read_input(argv[0]), unix_ms())
    except Rejected as error:
        result = fixed_output("error", str(error))
    except (OSError, ValueError, RecursionError):
        result = fixed_output("error", "compute_archive_unreadable")
    print(canonical(result))


if __name__ == "__main__":
    main(sys.argv[1:])
