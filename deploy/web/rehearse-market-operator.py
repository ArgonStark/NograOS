#!/usr/bin/env python3
"""Run the three market rehearsals and print one operator JSON report."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from time import time

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "runtime"))
import csv_private_delivery
from test_settled_dispatch import loopback_server


def run_evidence(arguments, scope):
    # These are the existing offline integration suites. Keep their logs and
    # fixture order IDs out of the report, including on failure.
    env = {key: os.environ[key] for key in ("PATH", "HOME", "CARGO_TARGET_DIR", "CARGO_HOME", "RUSTUP_HOME", "TMPDIR")
           if key in os.environ}
    env.update(PYTHONDONTWRITEBYTECODE="1", NODE_NO_WARNINGS="1")
    try:
        run = subprocess.run([sys.executable, "-B", *arguments], cwd=ROOT, env=env,
                             capture_output=True, text=True, timeout=180, check=True)
        rows = [json.loads(line) for line in run.stdout.splitlines() if line.startswith("{")]
        matches = [row for row in rows if isinstance(row, dict) and row.get("scope") == scope]
        return matches[0] if len(matches) == 1 else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def suite(pattern):
    return ["-m", "unittest", "discover", "-s", "runtime", "-p", pattern]


def observation(result, at=None):
    return {"observed_at_unix_s": at or int(time()), **({"report": result} if result is not None else {"error": True})}


def main():
    # The extraction worker gate is time-limited, so collect it after the
    # inference heartbeat rehearsal. Both run their own disposable database.
    expired = run_evidence(["deploy/web/smoke-inference-quotes.py", "InferenceQuoteRolloutSmoke"], "loopback_inference_capacity")
    expired_at = expired.get("observed_at_unix_s") if expired else None
    if expired:
        expired["quote"] = {"deadline_unix_s": expired.get("deadline_unix_s")}
    inference = run_evidence(suite("test_inference_buyer_acceptance.py"), "loopback_inference_acceptance")
    csv = run_evidence(suite("test_csv_private_delivery.py"), "loopback_csv_acceptance")
    extraction = run_evidence(suite("test_first_sale_recovery.py"), "loopback_fixture")
    evidence = {"version": 1, "scope": "fixture", "extraction_recovery": observation(extraction),
                "inference_profile": observation(inference.get("profile_preflight") if inference else None),
                "inference_quote": observation(expired, expired_at), "inference_recovery": observation(inference),
                "csv_recovery": observation(csv),
                "extraction": observation(extraction.get("readiness") if extraction else None,
                                          extraction.get("capacity_checked_at_unix_s") if extraction else None)}
    with tempfile.TemporaryDirectory() as work:
        path = Path(work) / "evidence.json"
        path.write_text(json.dumps(evidence), encoding="utf-8")
        path.chmod(0o600)
        database = Path(work) / "csv.sqlite3"
        csv_private_delivery.initialize(database)
        with loopback_server(csv_private_delivery.handler_for(database)) as port:
            return subprocess.run(["node", "runtime/market-operator-readiness.mjs", "--evidence", str(path),
                                   "--csv-origin", f"http://127.0.0.1:{port}"], cwd=ROOT, check=False).returncode


if __name__ == "__main__":
    sys.exit(main())
