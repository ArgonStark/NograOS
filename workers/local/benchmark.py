#!/usr/bin/env python3
"""Time a fresh admission and extraction of the public two-document fixture."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


HERE = Path(__file__).resolve().parent
FIXTURE = HERE.parents[1] / "contracts/examples/order.json"


def has_hours(text):
    clock = re.search(r"\b0?9(?::00\b|\s*a\.?m\b)(?!\s*p\.?m\b)", text, re.I)
    weekdays = re.search(r"\bweekdays?\b", text, re.I)
    return bool(clock and weekdays)


def check_fixture(result, order):
    rows = result["rows"]
    docs = order["documents"]
    if result["order_id"] != order["order_id"] or [r["id"] for r in rows] != [d["id"] for d in docs]:
        return False
    notice, poster = rows
    return (isinstance(notice["answer"], str) and has_hours(notice["answer"])
            and isinstance(notice["evidence"], str) and has_hours(notice["evidence"])
            and notice["evidence"] in docs[0]["text"]
            and poster["answer"] is None and poster["evidence"] is None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--intake", default="nogra-intake", help="path or command for the Rust intake CLI")
    parser.add_argument("--model", required=True, help="alias on the running llama.cpp server")
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()
    order = json.loads(FIXTURE.read_text())
    order["delivery_window_secs"] = 600
    with tempfile.TemporaryDirectory() as work:
        db = Path(work) / "orders.sqlite3"
        request = Path(work) / "order.json"
        request.write_text(json.dumps(order))
        admission = subprocess.run([args.intake, db, request], check=True, stdout=subprocess.PIPE)
        snapshot = json.loads(admission.stdout)
        if snapshot["status"] != "quoted":
            raise SystemExit("fixture admission was declined")
        start = time.monotonic()
        execution = subprocess.run([sys.executable, HERE / "extract.py", db, order["order_id"],
                                    "--model", args.model, "--port", str(args.port)], stdout=subprocess.PIPE)
        elapsed = round(time.monotonic() - start, 3)
    result = json.loads(execution.stdout) if execution.returncode == 0 else None
    passed = result is not None and check_fixture(result, order)
    print(json.dumps({"fixture": "library-hours-v1", "model_alias": args.model,
                      "estimated_seconds": snapshot["quote"]["estimated_seconds"],
                      "execution_seconds": elapsed, "worker_exit_code": execution.returncode,
                      "fixture_passed": passed, "result": result}, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
