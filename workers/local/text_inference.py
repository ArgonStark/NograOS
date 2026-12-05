#!/usr/bin/env python3
"""Run a bounded general text prompt on the operator's single local Qwen worker."""
import argparse
import hashlib
import http.client
import json
import re
import signal
import sys
import time

if __package__:
    from . import context_fit, extract
else:
    import context_fit
    import extract

MODEL = "nogra-local"
MAX_PROMPT_BYTES = 8192
MAX_REQUEST_BYTES = 65536
MAX_SECONDS = 60
EMPTY_THINKING_PREFIX = re.compile(r"\A[ \t\r\n]*<think>[ \t\r\n]*</think>(?:\r?\n){0,2}")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def read_request(stream):
    raw = stream.read(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        raise ValueError("request exceeds 64 KiB")
    try:
        request = json.loads(raw.decode("utf-8"), object_pairs_hook=context_fit.unique_fields)
        if not isinstance(request, dict) or set(request) != {"model", "prompt", "max_output_tokens"}:
            raise ValueError
        prompt, limit = request["prompt"], request["max_output_tokens"]
        if (request["model"] != MODEL or not isinstance(prompt, str) or not prompt.strip()
                or len(prompt.encode("utf-8")) > MAX_PROMPT_BYTES or type(limit) is not int
                or not 1 <= limit <= extract.MAX_OUTPUT_TOKENS):
            raise ValueError
    except (ValueError, RecursionError):
        raise ValueError("invalid text-inference request") from None
    return request


def measure_prompt(request, port):
    profile = context_fit.profile(port, MODEL)
    messages = [{"role": "user", "content": request["prompt"]}]
    _, tokens = context_fit.prompt_tokens(port, messages)
    return profile, messages, len(tokens)


def measure(request, port):
    with extract.model_slot(port, exclusive=True):
        profile, _, count = measure_prompt(request, port)
        if context_fit.profile(port, MODEL) != profile:
            raise ValueError("model profile changed during measurement")
        return {"profile_sha256": profile, "prompt_tokens": count}


def final_answer(message):
    text = message.get("content")
    if message.get("role") != "assistant" or not isinstance(text, str):
        raise ValueError("invalid text completion")
    if not isinstance(message.get("reasoning_content"), str):
        # Older servers can leave an empty reasoning envelope in the final answer.
        text = EMPTY_THINKING_PREFIX.sub("", text, count=1)
        if text.lstrip().startswith(("<think>", "</think>")):
            raise ValueError("unseparated reasoning in inference response")
    if not text.strip():
        raise ValueError("inference response has no final answer")
    return text


def run(request, port, *, expected_profile=None, expected_prompt_tokens=None):
    if not 1 <= port <= 65535:
        raise ValueError("invalid loopback model port")
    with extract.model_slot(port, exclusive=True):
        started = time.monotonic_ns()
        profile, messages, prompt_count = measure_prompt(request, port)
        if prompt_count + request["max_output_tokens"] > context_fit.CONTEXT_TOKENS:
            raise ValueError("prompt and output budget exceed model context")
        if ((expected_profile is not None and profile != expected_profile)
                or (expected_prompt_tokens is not None and prompt_count != expected_prompt_tokens)):
            raise ValueError("model profile or prompt size changed since reservation")
        limit = request["max_output_tokens"]
        payload = {"model": MODEL, "messages": messages, "max_tokens": limit, "temperature": 0, "stream": False,
                   "reasoning_format": "deepseek"}
        data = context_fit.request_json(port, "/v1/chat/completions", payload, timeout=MAX_SECONDS,
                                        max_bytes=MAX_REQUEST_BYTES)
        if data.get("model") != MODEL or not isinstance(data.get("choices"), list) or len(data["choices"]) != 1:
            raise ValueError("unexpected inference response")
        choice = data["choices"][0]
        if choice["finish_reason"] not in ("stop", "length"):
            raise ValueError("invalid text completion")
        text = final_answer(choice["message"])
        usage = data["usage"]
        counts = {k: usage[k] for k in ("prompt_tokens", "completion_tokens", "total_tokens")}
        if (not all(type(n) is int for n in counts.values()) or counts["prompt_tokens"] != prompt_count
                or not 1 <= counts["completion_tokens"] <= limit
                or counts["total_tokens"] != counts["prompt_tokens"] + counts["completion_tokens"]):
            raise ValueError("inconsistent model usage")
        return {"service_id": "text-inference", "model": MODEL, "model_id": "unsloth/Qwen3.5-2B-GGUF:Q4_K_M",
                "profile_sha256": profile,
                "text": text, "finish_reason": choice["finish_reason"], "usage": counts,
                "elapsed_ms": (time.monotonic_ns() - started) // 1_000_000,
                "request_sha256": digest(context_fit.json_bytes(request)), "output_sha256": digest(text.encode("utf-8"))}


def invoke(args):
    def expired(signum, frame):
        raise TimeoutError("text inference deadline elapsed")

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, MAX_SECONDS)
    try:
        request = read_request(sys.stdin.buffer)
        if getattr(args, "measure_only", False):
            return measure(request, args.port)
        return run(request, args.port, expected_profile=getattr(args, "expected_profile", None),
                   expected_prompt_tokens=getattr(args, "expected_prompt_tokens", None))
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError, http.client.HTTPException):
        raise ValueError("Text inference unavailable or input invalid.") from None
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def arguments(parser):
    parser.add_argument("--port", type=int, default=8080, help="local llama.cpp port")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    arguments(parser)
    parser.add_argument("--measure-only", action="store_true", help="measure the prompt and report its model profile")
    parser.add_argument("--expected-profile", help="profile digest pinned by a private reservation")
    parser.add_argument("--expected-prompt-tokens", type=int, help="prompt size measured before reservation")
    try:
        print(json.dumps(invoke(parser.parse_args()), ensure_ascii=False))
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError, http.client.HTTPException):
        sys.exit("Text inference unavailable or input invalid.")
