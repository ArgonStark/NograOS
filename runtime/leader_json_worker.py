"""Poll the enrolled loopback tunnel for bounded Testnet JSON normalization jobs."""
import hashlib
import http.client
import os
import re
import sys
import time

from worker_channel import post
from json_private_delivery import execute_json

PORT = 18877
ENDPOINT = "testnet-json/next"


def work_once(token, *, exchange=post, execute=execute_json):
    job = exchange(PORT, ENDPOINT, token, {})
    if job is None:
        return
    if not isinstance(job, dict) or set(job) != {"version", "service_id", "network", "lease", "input_sha256", "document"}:
        raise ValueError("invalid private job")
    if (type(job["version"]) is not int or job["version"] != 1 or job["service_id"] != "json-normalize"
            or job["network"] != "hedera:testnet" or not isinstance(job["lease"], str)
            or not re.fullmatch(r"[a-f0-9]{64}", job["lease"]) or not isinstance(job["document"], str)):
        raise ValueError("invalid Testnet JSON job")
    raw = job["document"].encode("utf-8")
    if len(raw) > 16384 or hashlib.sha256(raw).hexdigest() != job["input_sha256"]:
        raise ValueError("invalid Testnet JSON input")
    exchange(PORT, ENDPOINT, token, {"lease": job["lease"], "input_sha256": job["input_sha256"], "result": execute(raw)})


def main():
    token = os.environ.get("NOGRA_TESTNET_WORKER_TOKEN", "")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{32,128}", token):
        sys.exit("A private Testnet worker enrollment is required.")
    # Publish capacity only after the actual local Linux sandbox and executor have passed a check.
    if not execute_json(b"{}")["valid"]:
        sys.exit("The local JSON worker is unavailable.")
    while True:
        try:
            work_once(token)
        except PermissionError:
            sys.exit("Testnet worker enrollment rejected.")
        except (ValueError, OSError, http.client.HTTPException):
            time.sleep(2)
        time.sleep(0.5)


if __name__ == "__main__":
    main()
