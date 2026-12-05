#!/usr/bin/env python3
"""Rehearse the quote-only pilot with a real, operator-provided loopback model."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[3]
PYTHON = [sys.executable, "-B"]
PROFILE = "a85e3e4a07693ab38599c993b9d25f796c6e56edd09b2cdca84a533bedd6b8f5"
HOST = "inference-pilot.invalid"
AVAILABILITY = "/api/inference/availability"


def ports():
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(5)]
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        return [sock.getsockname()[1] for sock in sockets]


def stop(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=6)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=3)


@contextmanager
def start(args, log, **env):
    with log.open("wb") as diagnostics, subprocess.Popen(
        args, cwd=ROOT, env={**os.environ, **env}, stdin=subprocess.DEVNULL,
        stdout=diagnostics, stderr=diagnostics,
    ) as child:
        try:
            yield child
        finally:
            stop(child)


def wait_for(condition, seconds, description, *children):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if any(child.poll() is not None for child in children):
            raise RuntimeError(f"Process exited before {description}")
        try:
            result = condition()
        except OSError:
            result = None
        if result:
            return result
        time.sleep(0.10)
    raise RuntimeError(f"Timed out checking {description}")


def request(port, path, *, method="GET", body=None, bearer=None, peer="192.0.2.1", **headers):
    headers.update({"Host": HOST, "X-Nogra-Peer": peer})
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    if body is not None:
        headers["Content-Type"] = "application/json"
    with closing(HTTPConnection("127.0.0.1", port, timeout=4)) as connection:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        data = response.read(256 * 1024 + 1)
    if len(data) > 256 * 1024:
        raise ValueError("Oversized staging response")
    return response.status, json.loads(data) if data else None


def model_sample(model_port, cap):
    sample = {"model": "nogra-local", "prompt": "List five simple uses of a sundial.", "max_output_tokens": cap}
    result = subprocess.run([*PYTHON, "-m", "workers.local.services", "invoke", "text-inference",
                             "--port", str(model_port)], cwd=ROOT, check=True, timeout=60,
                            input=json.dumps(sample), capture_output=True, text=True)
    row = json.loads(result.stdout)
    assert row["profile_sha256"] == PROFILE
    assert row["usage"]["completion_tokens"] <= cap
    return {"elapsed_ms": row["elapsed_ms"], "usage": row["usage"], "finish": row["finish_reason"]}


def rehearse(model_port, binary):
    raw_profile = subprocess.check_output([*PYTHON, "-c", "import sys; sys.path.insert(0, 'workers/local'); "
        "from context_fit import profile; print(profile(int(sys.argv[1]), 'nogra-local'))", str(model_port)],
        cwd=ROOT, text=True, timeout=6).strip()
    if raw_profile != PROFILE:
        raise ValueError("Use the pinned isolated nogra-local profile")
    with tempfile.TemporaryDirectory(prefix="nogra-inference-pilot-") as temporary, ExitStack() as stack:
        work = Path(temporary)
        database, ledger = work / "admission.sqlite3", work / "bindings.sqlite3"
        database.touch(mode=0o600)
        intake_port, worker_port, gateway_port, primary_port, checkout_port = ports()
        primary_token, intake_token, worker_token = (secrets.token_hex(32) for _ in range(3))
        # An isolated host and unbound primary/checkout ports keep sample traffic on the v2 lane.
        intake = stack.enter_context(start([*PYTHON, "runtime/quote_http.py", str(database), "--port", str(intake_port),
            "--intake-bin", binary, "--buyer-results", "--text-inference", "--inference-pilot"],
            work / "intake.log", NOGRA_INTAKE_TOKEN=intake_token))
        listener = stack.enter_context(start([*PYTHON, "runtime/worker_channel.py", "--port", str(worker_port), "serve",
            str(database), "--text-inference", "--capacity-window-seconds", "120", "--capacity-profile-sha256", PROFILE],
            work / "channel.log", NOGRA_WORKER_TOKEN=worker_token))
        gateway_js = """
import { buyerGateway, buyerLedger } from './runtime/buyer-gateway.mjs';
const [file, ingress, primary, checkout, inference] = process.argv.slice(1);
const ledger = buyerLedger(file, 8);
buyerGateway({host:'inference-pilot.invalid', token:process.env.NOGRA_INTAKE_TOKEN,
  inferenceIntakeToken:process.env.NOGRA_BUYER_INFERENCE_INTAKE_TOKEN,
  intakePort:Number(primary), checkoutPort:Number(checkout), inferenceIntakePort:Number(inference),
  checkout:'challenge', inferenceAvailability:true, ledger}).listen(Number(ingress),'127.0.0.1');
"""
        gateway = stack.enter_context(start(["node", "--input-type=module", "-e", gateway_js, ledger, str(gateway_port),
            str(primary_port), str(checkout_port), str(intake_port)], work / "gateway.log",
            NOGRA_INTAKE_TOKEN=primary_token, NOGRA_BUYER_INFERENCE_INTAKE_TOKEN=intake_token))
        status = lambda: request(gateway_port, AVAILABILITY)
        wait_for(lambda: (reply if (reply := status())[0] == 200 else None), 8, "gateway readiness", intake, listener, gateway)
        assert status()[1]["worker"] == {"state": "unavailable"}
        sample = json.loads((ROOT / "contracts/examples/text-inference-quote.json").read_text())
        policy = json.loads((ROOT / "contracts/text-inference-pilot.json").read_text())
        unsupported = json.dumps({**sample, "order_id": "unsupported-" + secrets.token_hex(16), "model": "other-model"})
        assert request(gateway_port, "/api/quotes", method="POST", body=unsupported, bearer=secrets.token_hex(32)) == (
            400, {"error": "outside_inference_pilot"})
        buyers = [secrets.token_hex(32) for _ in range(2)]
        bodies = [json.dumps({**sample, "order_id": "pilot-" + secrets.token_hex(16), "prompt": prompt,
                              "max_output_tokens": cap})
                  for prompt, cap in (("Describe a sundial in a sentence.", 1),
                                      ("Name two parts of a sundial.", policy["max_output_tokens"]))]
        order_ids = [json.loads(body)["order_id"] for body in bodies]

        def quote(index, stage):
            code, result = request(gateway_port, "/api/quotes", method="POST", body=bodies[index], bearer=buyers[index],
                                   peer=f"192.0.2.{10 + 3 * stage + index}")
            assert code == 200 and result["order_id"] == order_ids[index]
            return result

        def heartbeat():
            with closing(sqlite3.connect(database, timeout=1)) as db:
                row = db.execute("""
                    SELECT fresh_until_s FROM worker_offer_heartbeat WHERE fresh_until_s>unixepoch('subsec')
                """).fetchone()
            return row[0] if row else None

        with ThreadPoolExecutor(max_workers=2) as clients:
            originals = list(clients.map(lambda index: quote(index, 0), range(2)))
        assert all(result["inference_capacity"]["state"] == "unavailable" for result in originals)
        assert all(result["quote"]["amount_atomic"] == policy["quote_amount_atomic"] and
                   result["quote"]["estimated_seconds"] == policy["estimated_seconds"] for result in originals)
        with start([*PYTHON, "runtime/worker_channel.py", "--port", str(worker_port), "check-inference-quotes",
                    "--model-port", str(model_port), "--watch"], work / "sampler.log", NOGRA_WORKER_TOKEN=worker_token) as sampler:
            began = time.monotonic()
            with closing(sqlite3.connect(database, timeout=1)) as db:
                observed = wait_for(lambda: (rows if len(rows := db.execute("""
                    SELECT order_id,prompt_tokens FROM inference_quote_checks WHERE profile=? AND fresh_until>unixepoch()
                    ORDER BY requested_ns
                """, (PROFILE,)).fetchall()) == 2 else None), 20, "two serialized size checks", sampler, listener)
            sizing_ms = round((time.monotonic() - began) * 1000)
            ready = [quote(i, 1) for i in range(2)]
            assert all(row["inference_capacity"]["state"] == "available" for row in ready)
            observed_status = status()[1]
            assert observed_status["worker"]["state"] == "recent" and observed_status["purchase_enabled"] is False
            for buyer, order_id in zip(buyers, order_ids):
                path = f"/api/orders/{order_id}"
                assert request(gateway_port, path + "/result", bearer=buyer)[0] == 404
                assert request(gateway_port, path + "/result", bearer=secrets.token_hex(32))[0] == 404
                assert request(gateway_port, path + "/payment", method="POST", bearer=buyer)[0] == 503
                assert request(gateway_port, path + "/payment", method="POST", bearer=buyer,
                               **{"Payment-Signature": "Zml4dHVyZQ=="})[0] == 503
            assert request(gateway_port, "/worker/inference/quote/claim", method="POST")[0] == 404
            # A private long sample occupies the one model slot during this quote-only rehearsal.
            with ThreadPoolExecutor(max_workers=1) as local:
                busy_sample = local.submit(model_sample, model_port, 256)
                wait_for(lambda: not heartbeat(), 17, "busy worker withdrawal", sampler)
                assert not busy_sample.done()
                assert status()[1]["worker"] == {"state": "unavailable"}
                long_sample = busy_sample.result(timeout=45)
            wait_for(heartbeat, 8, "worker recovery after private inference", sampler)
            assert status()[1]["worker"]["state"] == "recent"
        # Stop the publisher and wait through the last authenticated offer before retrying.
        with closing(sqlite3.connect(database, timeout=1)) as db:
            cutoff, = db.execute("SELECT fresh_until_s FROM worker_offer_heartbeat").fetchone()
        wait_for(lambda: time.time() >= cutoff, 17, "worker offer expiry", listener, gateway)
        after_status = status()[1]
        assert after_status["worker"] == {"state": "unavailable"}
        after = [quote(i, 2) for i in range(2)]
        for original, warm, cold in zip(originals, ready, after):
            assert original["quote"] == warm["quote"] == cold["quote"]
            assert cold["inference_capacity"] == {"state": "unavailable"}
        with closing(sqlite3.connect(database, timeout=1)) as db:
            assert db.execute("SELECT count(*) FROM admissions").fetchone()[0] == 2
            assert db.execute("SELECT count(*) FROM deliveries").fetchone()[0] == 0
        outputs = [model_sample(model_port, policy["max_output_tokens"]), long_sample]
        return {"scope": "loopback_distinct_quote_lane_real_model", "profile_sha256": PROFILE,
                "simultaneous_customer_quotes": 2, "worker_slots": 1,
                "two_serialized_sizing_checks_ms": sizing_ms, "measured_prompt_tokens": [row[1] for row in observed],
                "quoted_tinybar": ready[0]["quote"]["amount_atomic"],
                "admission_estimated_cost_tinybar": ready[0]["quote"].get("estimated_cost_atomic"),
                "catalog_modes": ["quote-only"],
                "status_before_during_busy_recovered_and_stopped": ["unavailable", "recent", "unavailable", "recent", "unavailable"],
                "checkout_http_status": 503, "result_http_status_without_delivery": 404,
                "unsupported_model_http_status": 400, "model_samples": outputs,
                "settlements": 0, "deliveries": 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-port", type=int, required=True, help="isolated local model or SSH loopback forward")
    parser.add_argument("--intake", type=Path, default=ROOT / "target/release/nogra-intake")
    args = parser.parse_args()
    if not 1024 <= args.model_port <= 65535 or args.model_port == 8080:
        parser.error("use an isolated loopback port other than the existing model's port 8080")
    print(json.dumps(rehearse(args.model_port, args.intake.resolve(strict=True)), indent=2))


if __name__ == "__main__":
    main()
