#!/usr/bin/env python3
"""Publish public Mainnet observations to one pinned physical Leader using the existing SSH login."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
os.umask(0o077)


def store(name, data):
    temporary = ROOT / (name + ".new")
    temporary.write_bytes(data)
    temporary.replace(ROOT / name)


def should_collect(history, now):
    if not history:
        return True
    latest = history[-1]
    if latest.get("status") == "verified":
        # Preserve half the short quote window for acquisition and remote verification.
        return latest.get("valid_until_ms", 0) <= (now + 15) * 1000
    failures = 0
    for entry in reversed(history):
        if entry.get("status") != "unavailable":
            break
        failures += 1
    wait = min(120, 15 * 2 ** min(3, max(0, failures - 1)))
    return now >= latest["finished_unix_s"] + wait


def main():
    node, account, source_ip, host_key_alias, destination = sys.argv[1:]
    with (ROOT / "publisher.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        started = int(time.time())
        history = ROOT / "history.json"
        saved = json.loads(history.read_bytes())[-11:] if history.exists() else []
        if not should_collect(saved, time.time()):
            return
        record = {"started_unix_s": started, "status": "unavailable", "stage": "public_observation"}
        try:
            checked = subprocess.run([node, ROOT / "leader-observer.mjs", "collect", account, ROOT / "last-snapshot.json"],
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=70,
                                     env={"HOME": str(Path.home()), "PATH": "/usr/bin:/bin"})
            packet = json.loads(checked.stdout)
            if len(checked.stdout) > 1536 * 1024 or packet["value"]["account"] != account:
                raise ValueError("Unexpected public snapshot")
            # Host key verification, no forwarding. Serialize on both ends and publish the completed file atomically.
            command = """set -eu
test "$(hostname)" = nogra-build
umask 077
cd "$HOME/.local/share/nograos/defi-observer"
partial=$(mktemp "./incoming.XXXXXX")
trap 'rm -f -- "$partial"' EXIT
cat > "$partial"
mv "$partial" input.json
systemctl --user start nogra-treasury-observer.service
cat state/last-verified.json"""
            record["stage"] = "remote_review"
            reply = subprocess.run(["/usr/bin/ssh", "-b", source_ip, "-o", "HostKeyAlias=" + host_key_alias,
                                    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=6",
                                    "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", destination, command],
                                   input=checked.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=20)
            data = json.loads(reply.stdout)
            ev, review = data["evidence"], data["preview"]
            if (review["snapshot_sha256"] != packet["sha256"] or review["evidence_sha256"] != ev["evidence_sha256"]
                    or review["transaction_bytes"] is not None or review["signature"] is not None
                    or review["approval_status"] != "observation_only" or review["account"] != account
                    or review["valid_until_unix_ms"] <= time.time()*1000):
                raise ValueError("Physical review mismatched or expired")
            record["stage"] = "independent_verification"
            store("evidence.json", json.dumps(ev, ensure_ascii=False).encode())
            subprocess.run([node, ROOT / "verify-leader-treasury.mjs", ROOT / "evidence.json", account],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=5)
            store("last-snapshot.json", checked.stdout)
            store("last-verified.json", reply.stdout)
            del record["stage"]
            record.update(status="verified", valid_until_ms=review["valid_until_unix_ms"],
                          events_scanned_at=packet["value"]["events"]["scanned_at"], block=ev["report"]["block"]["number"], decision=review["decision"],
                          evidence_sha256=review["evidence_sha256"], snapshot_sha256=packet["sha256"])
        finally:
            record["finished_unix_s"] = int(time.time())
            store("history.json", json.dumps([*saved, record]).encode())


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
