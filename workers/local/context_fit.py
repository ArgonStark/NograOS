#!/usr/bin/env python3
"""Measure the prompt budget for every document in a saved local admission."""
import argparse
from contextlib import closing
import hashlib
import http.client
import json
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys

if __package__:
    from .extract import MAX_OUTPUT_TOKENS, completion_request
else:
    from extract import MAX_OUTPUT_TOKENS, completion_request


CONTEXT_TOKENS = 4096
PINNED_BUILD = "b12969-74e7f4465"
PINNED_TEMPLATE_SHA256 = "7f0e529032c25183bcd66c7f238da2d377f43be754a94e2725a58c4e16d2ed67"
MAX_BYTES = 256 * 1024
CHECK_SECONDS = 30
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
TOKENIZE_OPTIONS = {"add_special": False, "parse_special": True, "with_pieces": False}


class Unavailable(ValueError):
    """Safe diagnostic code, independent of stored and server response data."""


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("ambiguous JSON")
        result[key] = value
    return result


def read_order(path, order_id):
    if not ID.fullmatch(order_id):
        raise Unavailable("invalid_order_id")
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
        row = db.execute("""
            SELECT request_json, snapshot_json FROM admissions WHERE order_id=?
              AND typeof(request_json)='text' AND length(CAST(request_json AS BLOB))<=?
              AND typeof(snapshot_json)='text' AND length(CAST(snapshot_json AS BLOB))<=?
        """, (order_id, MAX_BYTES, MAX_BYTES)).fetchone()
    if row is None:
        raise Unavailable("admission_unavailable")
    raw, saved = row
    snapshot = json.loads(saved, object_pairs_hook=unique_fields)
    if (snapshot["order_id"] != order_id or snapshot["status"] != "quoted"
            or snapshot["guard"]["decision"] != "approved" or type(snapshot["quote"]["deadline_unix_s"]) is not int):
        raise Unavailable("admission_unavailable")
    return raw.encode()


def check_order(path, order_id, model, port, intake_bin):
    raw_bytes = read_order(path, order_id)
    return check_request(raw_bytes, order_id, model, port, intake_bin)


def check_input(raw_bytes, order_id):
    if not isinstance(order_id, str) or not ID.fullmatch(order_id):
        raise Unavailable("invalid_order_id")
    if not isinstance(raw_bytes, bytes) or len(raw_bytes) > MAX_BYTES:
        raise Unavailable("invalid_stored_request")


def check_request(raw_bytes, order_id, model, port, intake_bin):
    """Measure exact UTF-8 bytes. Workers should call check_request_bounded."""
    check_input(raw_bytes, order_id)
    try:
        validation = subprocess.run([intake_bin, "--validate-stdin"], input=raw_bytes, timeout=3,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={})
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Unavailable("validator_unavailable") from exc
    if validation.returncode == 2:
        raise Unavailable("invalid_stored_request")
    if validation.returncode != 0:
        raise Unavailable("validator_unavailable")
    order = json.loads(raw_bytes.decode("utf-8"), object_pairs_hook=unique_fields)
    if order["order_id"] != order_id:
        raise Unavailable("admission_unavailable")
    return measure(order, sha256(raw_bytes), model, port)


def request_json(port, path, body=None, *, timeout=5, max_bytes=MAX_BYTES):
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)) as conn:
        if body is None:
            conn.request("GET", path)
        else:
            conn.request("POST", path, json_bytes(body), {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise Unavailable("model_endpoint_unavailable")
        raw = response.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise Unavailable("model_response_too_large")
        return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)


def idle_context(port):
    slots = request_json(port, "/slots")
    if (not isinstance(slots, list) or len(slots) != 1 or type(slots[0]["n_ctx"]) is not int
            or slots[0]["is_processing"] is not False):
        raise Unavailable("slot_profile_mismatch")
    return slots[0]["n_ctx"]


def profile(port, model, *, context_tokens=CONTEXT_TOKENS):
    models = request_json(port, "/v1/models")["data"]
    if not isinstance(models, list) or len(models) != 1 or models[0]["id"] != model:
        raise Unavailable("model_alias_mismatch")
    if idle_context(port) != context_tokens:
        raise Unavailable("slot_profile_mismatch")
    props = request_json(port, "/props")
    template = props["chat_template"]
    build = props["build_info"]
    reasoning = props["default_generation_settings"]["params"]["reasoning_format"]
    if (props["model_alias"] != model or type(props["total_slots"]) is not int or props["total_slots"] != 1
            or build != PINNED_BUILD or reasoning != "none" or not isinstance(template, str)
            or sha256(template.encode()) != PINNED_TEMPLATE_SHA256):
        raise Unavailable("model_profile_mismatch")
    return sha256(json_bytes({"build": build, "model": model, "template_sha256": PINNED_TEMPLATE_SHA256,
                              "reasoning_format": reasoning, "context_tokens": context_tokens, "slots": 1,
                              "tokenize": TOKENIZE_OPTIONS, "request_format": completion_request("", {"text": ""}, model)}))


def prompt_tokens(port, messages, *, chat_template_kwargs=None, before_tokenize=None):
    template = {"messages": messages}
    if chat_template_kwargs is not None:
        template["chat_template_kwargs"] = chat_template_kwargs
    prompt = request_json(port, "/apply-template", template)["prompt"]
    if not isinstance(prompt, str) or not prompt.strip():
        raise Unavailable("invalid_templated_prompt")
    if before_tokenize is not None:
        before_tokenize()
    tokens = request_json(port, "/tokenize", {"content": prompt, **TOKENIZE_OPTIONS})["tokens"]
    if not isinstance(tokens, list) or not tokens or any(type(t) is not int or t < 0 for t in tokens):
        raise Unavailable("invalid_tokenization")
    return prompt, tokens


def measure(order, request_hash, model, port):
    profile_hash = profile(port, model)
    results = []
    prompt_hashes = []
    for pos, doc in enumerate(order["documents"]):
        messages = completion_request(order["question"], doc, model)["messages"]
        prompt, tokens = prompt_tokens(port, messages)
        prompt_hashes.append(sha256(prompt.encode()))
        results.append({"position": pos, "prompt_tokens": len(tokens),
                        "fits": len(tokens) + MAX_OUTPUT_TOKENS <= CONTEXT_TOKENS})
    if profile(port, model) != profile_hash:
        raise Unavailable("model_profile_changed")
    fit = all(row["fits"] for row in results)
    return {"decision": "fits" if fit else "too_large", "context_tokens": CONTEXT_TOKENS,
            "reserved_output_tokens": MAX_OUTPUT_TOKENS, "documents": results, "request_sha256": request_hash,
            "profile_sha256": profile_hash, "check_sha256": sha256(json_bytes([request_hash, profile_hash, prompt_hashes, results]))}


def _report(check, *args):
    try:
        return check(*args)
    except Unavailable as exc:
        return {"decision": "unknown", "reason": str(exc)}
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, IndexError, AttributeError,
            RecursionError, OverflowError, http.client.HTTPException):
        return {"decision": "unknown", "reason": "unavailable_or_malformed"}


def _worker_main():
    order_id, model, port, intake_bin = sys.argv[1:]
    raw_bytes = sys.stdin.buffer.read(MAX_BYTES + 1)
    print(json.dumps(_report(check_request, raw_bytes, order_id, model, int(port), intake_bin)))


def check_request_bounded(raw_bytes, order_id, model, port, intake_bin):
    """Worker entry point, including from a thread. Returns a CLI-shaped report."""
    try:
        check_input(raw_bytes, order_id)
        # communicate() bounds writing the request as well as waiting for the result.
        completed = subprocess.run(
            [sys.executable, "-B", "-c", "from context_fit import _worker_main; _worker_main()",
             order_id, model, str(port), Path(intake_bin).resolve()],
            input=raw_bytes, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=CHECK_SECONDS, check=True, env={}, cwd=Path(__file__).resolve().parent,
        )
        return json.loads(completed.stdout)
    except subprocess.TimeoutExpired:
        return {"decision": "unknown", "reason": "check_timeout"}
    except Unavailable as exc:
        return {"decision": "unknown", "reason": str(exc)}
    except (OSError, ValueError, subprocess.CalledProcessError):
        return {"decision": "unknown", "reason": "unavailable_or_malformed"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("order_id")
    parser.add_argument("--intake-bin", type=Path, required=True, help="path to the local nogra-intake executable")
    parser.add_argument("--model", required=True, help="expected local model alias")
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()

    def expired(*_):
        raise TimeoutError("check deadline elapsed")

    old_handler = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, CHECK_SECONDS)
    try:
        report = _report(check_order, args.database, args.order_id, args.model, args.port, args.intake_bin.resolve())
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old_handler)
    print(json.dumps(report))
    return {"fits": 0, "too_large": 1, "unknown": 2}[report["decision"]]


if __name__ == "__main__":
    sys.exit(main())
