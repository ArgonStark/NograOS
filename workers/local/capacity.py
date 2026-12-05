#!/usr/bin/env python3
"""Measure cold-start memory eligibility for the local one-slot CPU worker."""
import json
from pathlib import Path
import platform
import re
import sys


MODEL_BYTES = 1_280_835_840
PEAK_RSS_BYTES = 2_008_720 * 1024
OS_HEADROOM_BYTES = 512 * 1024**2
CGROUP_MOUNT = "/sys/fs/cgroup"


class UnknownCapacity(ValueError):
    pass


def memory_bytes(text):
    if not re.fullmatch(r"[0-9]+", text):
        raise UnknownCapacity("invalid_memory_measurement")
    return int(text)


def host_memory(proc):
    fields = {}
    for line in (proc / "meminfo").read_text().splitlines():
        match = re.fullmatch(r"(MemTotal|MemAvailable):\s+([0-9]+) kB", line)
        if match:
            fields[match[1]] = int(match[2]) * 1024
    if set(fields) != {"MemTotal", "MemAvailable"} or fields["MemAvailable"] > fields["MemTotal"]:
        raise UnknownCapacity("host_memory_unavailable")
    return fields["MemTotal"], fields["MemAvailable"]


def cgroup_headroom(proc, mount):
    # Debian's unified hierarchy. Reject layouts where parent limits may be hidden.
    membership = [line.split(":", 2) for line in (proc / "self/cgroup").read_text().splitlines()]
    if any(len(row) != 3 for row in membership):
        raise UnknownCapacity("cgroup_membership_unavailable")
    paths = [path for group, controllers, path in membership if group == "0" and not controllers]
    if len(paths) != 1 or any("memory" in row[1].split(",") for row in membership):
        raise UnknownCapacity("unsupported_cgroup_hierarchy")
    parts = Path(paths[0])
    if parts.anchor != "/" or ".." in parts.parts:
        raise UnknownCapacity("cgroup_hierarchy_incomplete")
    records = (proc / "self/mountinfo").read_text().splitlines()
    full_mount = any(line.split()[3:5] == ["/", CGROUP_MOUNT] and " - cgroup2 " in line
                     for line in records)
    if not full_mount or (mount / "memory.max").exists():
        raise UnknownCapacity("cgroup_hierarchy_incomplete")

    group = mount
    headroom = None
    for segment in parts.parts[1:]:
        parent_controls = (group / "cgroup.subtree_control").read_text().split()
        group = group / segment
        if not group.is_dir():
            raise UnknownCapacity("cgroup_membership_unavailable")
        if "memory" not in parent_controls:
            continue
        limits = [(group / name).read_text().strip() for name in ("memory.max", "memory.high")]
        finite = [memory_bytes(limit) for limit in limits if limit != "max"]
        if finite:
            current = memory_bytes((group / "memory.current").read_text().strip())
            available = max(0, min(finite) - current)
            headroom = available if headroom is None else min(headroom, available)
    # Check the directory really exposes cgroup v2 even for a root-only membership.
    (group / "cgroup.controllers").read_text()
    return headroom


def measure(proc=Path("/proc"), mount=Path(CGROUP_MOUNT), *, system=None, arch=None,
            context_tokens=4096, peak_rss_bytes=PEAK_RSS_BYTES):
    system = platform.system() if system is None else system
    arch = platform.machine() if arch is None else arch
    required = max(MODEL_BYTES, peak_rss_bytes)
    result = {
        "profile": "qwen35-2b-q4km-cpu", "context_tokens": context_tokens,
        "os": system, "architecture": arch, "slots": 0, "decision": "declined",
        "model_bytes": MODEL_BYTES, "measured_peak_rss_bytes": peak_rss_bytes,
        "os_headroom_bytes": OS_HEADROOM_BYTES, "required_bytes": required,
    }
    if system != "Linux" or arch not in {"x86_64", "amd64"}:
        return {**result, "reason": "unmeasured_platform"}
    try:
        total, available = host_memory(proc)
        result.update(host_total_bytes=total, host_available_bytes=available)
        slack = cgroup_headroom(proc, mount)
    except UnknownCapacity as exc:
        return {**result, "reason": str(exc)}
    except (OSError, UnicodeError):
        return {**result, "reason": "memory_measurement_unavailable"}
    effective = available if slack is None else min(available, slack)
    allocatable = max(0, effective - OS_HEADROOM_BYTES)
    result.update(cgroup_headroom_bytes=slack, allocatable_bytes=allocatable)
    if allocatable < required:
        limit = "cgroup" if slack is not None and slack < available else "host"
        return {**result, "reason": f"insufficient_{limit}_memory"}
    return {**result, "decision": "eligible", "reason": "measured_profile_fits", "slots": 1}


if __name__ == "__main__":
    report = measure()
    print(json.dumps(report, indent=2))
    sys.exit(0 if report["slots"] else 1)
