"""Run the fixed compute workload and verify a local VM lease result."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import select
import signal
import struct
import subprocess
import time


DIRECTORY = Path(__file__).resolve().parent
RESULT = struct.Struct("<IQ")
MAX_SEED = 2**32 - 1
PROFILE = {
    "version": 1,
    "id": "compute.sum32.v1",
    "workload": "sum-descending-u32",
    "iterations": 16777216,
    "vcpus": 1,
    "guest_ram_bytes": 16384,
    "worker_cpu_seconds": 1,
    "wall_seconds": 3,
    "guest_result_bytes": 4,
    "network": False,
    "guest_devices": [],
}


def read_result(guest, deadline):
    result = bytearray()
    while len(result) <= RESULT.size:
        remaining = max(0, deadline - time.monotonic())
        if not select.select([guest.stdout], [], [], remaining)[0]:
            raise TimeoutError
        data = os.read(guest.stdout.fileno(), RESULT.size + 1 - len(result))
        if not data:
            return result
        result.extend(data)
    return result


def probe(seed):
    raw = (DIRECTORY / "manifest.json").read_bytes()
    profile = json.loads(raw)
    if profile != PROFILE or any(type(profile[key]) is not type(value) for key, value in PROFILE.items()):
        return {"status": "unavailable", "reason": "unsupported_profile"}
    digest = hashlib.sha256(raw).hexdigest()
    started = time.monotonic()
    deadline = started + profile["wall_seconds"]
    request = digest.encode("ascii") + struct.pack("<I", seed)
    try:
        with subprocess.Popen(
            [str(DIRECTORY / "compute-vm")], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ) as guest:
            try:
                # The host watches this pipe. Keep it open until the VM result arrives.
                guest.stdin.write(request)
                guest.stdin.flush()
                output = read_result(guest, deadline)
                code = guest.wait(timeout=max(0, deadline - time.monotonic()))
            finally:
                if guest.poll() is None:
                    guest.kill()
    except (TimeoutError, subprocess.TimeoutExpired):
        return {"status": "unavailable", "reason": "wall_limit"}
    except OSError:
        return {"status": "unavailable", "reason": "guest_host_unavailable"}

    reasons = {
        69: "backend_or_profile_unavailable",
        71: "guest_request_closed",
        -signal.SIGALRM: "wall_limit",
        -signal.SIGXCPU: "cpu_limit",
    }
    if code:
        return {"status": "unavailable", "reason": reasons.get(code, "guest_failed")}
    if len(output) != RESULT.size:
        return {"status": "unavailable", "reason": "invalid_result_size"}
    value, cpu_ns = RESULT.unpack(output)
    iterations = profile["iterations"]
    expected = (seed + iterations * (iterations + 1) // 2) & MAX_SEED
    wall_ns = round((time.monotonic() - started) * 1_000_000_000)
    if value != expected or not 0 < cpu_ns <= profile["worker_cpu_seconds"] * 1_000_000_000:
        return {"status": "unavailable", "reason": "result_or_cpu_measurement_invalid"}
    if wall_ns > profile["wall_seconds"] * 1_000_000_000:
        return {"status": "unavailable", "reason": "wall_limit"}
    return {
        "status": "completed",
        "scope": "local_vm_probe",
        "service": profile["id"],
        "manifest_sha256": digest,
        "result_u32": value,
        "worker_cpu_ns": cpu_ns,
        "wall_ns": wall_ns,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("seed", type=int, help="unsigned 32-bit input to the fixed workload")
    args = parser.parse_args()
    if not 0 <= args.seed <= MAX_SEED:
        parser.error("seed must fit an unsigned 32-bit integer")
    try:
        report = probe(args.seed)
    except (OSError, ValueError):
        report = {"status": "unavailable", "reason": "manifest_unavailable"}
    print(json.dumps(report, sort_keys=True))
    return 0 if report["status"] == "completed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
