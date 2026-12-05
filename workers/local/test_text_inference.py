from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import os
import select
import subprocess
import sys
import threading
import unittest
from unittest.mock import patch

from workers.local import extract, text_inference as inference

ROOT = Path(__file__).resolve().parents[2]
REQUEST = {"model": "nogra-local", "prompt": "به فارسی سلام کن", "max_output_tokens": 2}


@contextmanager
def model(count=4094, usage=None, reason="length", message=None):
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, data))
            if self.path == "/apply-template":
                reply = {"prompt": "template"}
            elif self.path == "/tokenize":
                reply = {"tokens": [1] * count}
            elif self.path == "/v1/chat/completions":
                reply = {"model": REQUEST["model"], "choices": [{"finish_reason": reason, "message":
                         message if message is not None else {"role": "assistant", "content": "سلام"}}],
                         "usage": usage or {"prompt_tokens": count, "completion_tokens": 2, "total_tokens": count + 2}}
            else:
                self.send_error(404)
                return
            raw = json.dumps(reply).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server.server_port, calls
        finally:
            server.shutdown()
            thread.join()


class TextInferenceTests(unittest.TestCase):
    def test_exact_context_usage_and_utf8_hashes(self):
        with model() as (port, calls), patch.object(inference.context_fit, "profile", return_value="a" * 64):
            out = inference.run(REQUEST, port)
        self.assertEqual([path for path, _ in calls], ["/apply-template", "/tokenize", "/v1/chat/completions"])
        self.assertEqual(calls[0][1]["messages"], [{"role": "user", "content": REQUEST["prompt"]}])
        self.assertEqual(calls[2][1]["messages"], calls[0][1]["messages"])
        self.assertEqual(calls[2][1]["max_tokens"], 2)
        self.assertEqual(calls[2][1]["reasoning_format"], "deepseek")
        self.assertEqual(out["text"], "سلام")
        self.assertEqual(out["usage"], {"prompt_tokens": 4094, "completion_tokens": 2, "total_tokens": 4096})
        self.assertEqual(out["finish_reason"], "length")
        self.assertEqual(out["output_sha256"], hashlib.sha256("سلام".encode()).hexdigest())
        canonical = json.dumps(REQUEST, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
        self.assertEqual(out["request_sha256"], hashlib.sha256(canonical).hexdigest())

    def test_only_final_content_is_published_for_stop_and_length(self):
        cases = (
            ("stop", {"content": "سلام", "reasoning_content": "reasoning fixture"}, "سلام"),
            ("length", {"content": "<think>\n\n</think>\n\nسلام"}, "سلام"),
            ("stop", {"content": "The literal tag is <think>."}, "The literal tag is <think>."),
            ("stop", {"content": "<think>literal tag</think>", "reasoning_content": ""}, "<think>literal tag</think>"),
        )
        for reason, message, expected in cases:
            with self.subTest(reason=reason, message=message), \
                    model(reason=reason, message={"role": "assistant", **message}) as (port, _), \
                    patch.object(inference.context_fit, "profile", return_value="a" * 64):
                out = inference.run(REQUEST, port)
                self.assertEqual((out["text"], out["finish_reason"]), (expected, reason))
                self.assertEqual(out["output_sha256"], hashlib.sha256(expected.encode()).hexdigest())
                self.assertEqual(out["usage"]["completion_tokens"], 2)
                self.assertNotIn("reasoning_content", out)

    def test_empty_or_unseparated_reasoning_cannot_form_a_result(self):
        cases = (
            {"content": "", "reasoning_content": "reasoning fixture"},
            {"content": None, "reasoning_content": "reasoning fixture"},
            {"content": "<think>\n</think>\n\n "},
            {"content": "<think>unclosed reason"},
            {"content": "<think>unseparated reason</think>سلام"},
        )
        for message in cases:
            with self.subTest(message=message), model(message={"role": "assistant", **message}) as (port, _), \
                    patch.object(inference.context_fit, "profile", return_value="a" * 64), self.assertRaises(ValueError):
                inference.run(REQUEST, port)

    def test_budget_and_profile_fail_before_generation(self):
        with model(4095) as (port, calls), patch.object(inference.context_fit, "profile", return_value="a" * 64):
            with self.assertRaisesRegex(ValueError, "exceed"):
                inference.run(REQUEST, port)
            self.assertNotIn("/v1/chat/completions", [path for path, _ in calls])
        with model() as (port, calls), patch.object(inference.context_fit, "profile", side_effect=ValueError("busy")):
            with self.assertRaises(ValueError):
                inference.run(REQUEST, port)
            self.assertFalse(calls)

    def test_report_rejects_mismatched_runtime_usage(self):
        wrong = {"prompt_tokens": 4093, "completion_tokens": 2, "total_tokens": 4095}
        with model(usage=wrong) as (port, _), patch.object(inference.context_fit, "profile", return_value="a" * 64):
            with self.assertRaisesRegex(ValueError, "usage"):
                inference.run(REQUEST, port)

    def test_shared_extraction_ownership_blocks_cli_even_while_model_idle(self):
        with model() as (port, calls), extract.model_slot(port):
            args = [sys.executable, "-B", "-m", "workers.local.services", "invoke", "text-inference", "--port", str(port)]
            result = subprocess.run(args, cwd=ROOT, input=json.dumps(REQUEST).encode(), capture_output=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(result.stdout)
            self.assertNotIn(REQUEST["prompt"].encode(), result.stderr)
            self.assertFalse(calls)
        with extract.model_slot(port, exclusive=True), self.assertRaises(extract.ModelSlotBusy):
            with extract.model_slot(port):
                self.fail("overlapping extraction")

    def test_enrolled_process_reserves_the_model_even_between_queue_claims(self):
        with model() as (port, calls):
            command = [sys.executable, "-B", "runtime/worker_channel.py", "--port", "1",
                       "work-loop", "--model", "nogra-local", "--model-port", str(port)]
            env = dict(os.environ, NOGRA_WORKER_TOKEN="fixture" * 6)
            child = subprocess.Popen(command, cwd=ROOT, env=env, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, text=True)
            try:
                self.assertTrue(select.select([child.stdout], [], [], 5)[0])
                self.assertEqual(child.stdout.readline().strip(), "model_unavailable")
                with self.assertRaises(extract.ModelSlotBusy):
                    inference.run(REQUEST, port)
                self.assertFalse(calls)
            finally:
                child.terminate()
                child.wait(5)
                child.stdout.close()
            with extract.model_slot(port, exclusive=True):
                pass

    def test_input_contract(self):
        for req in [dict(REQUEST, prompt="  "), dict(REQUEST, prompt="ژ" * 4097), dict(REQUEST, documents=[]),
                    dict(REQUEST, model="other"), dict(REQUEST, max_output_tokens=True),
                    dict(REQUEST, max_output_tokens=257)]:
            with self.subTest(req=list(req)), self.assertRaises(ValueError):
                inference.read_request(io.BytesIO(json.dumps(req).encode()))
        with self.assertRaises(ValueError):
            inference.read_request(io.BytesIO(b'{' + b' ' * 65536))
        with self.assertRaises(ValueError):
            inference.read_request(io.BytesIO(b'{"prompt":"1","prompt":"2","max_output_tokens":1,"model":"nogra-local"}'))
        longest = dict(REQUEST, prompt="ژ" * 4096)
        self.assertEqual(inference.read_request(io.BytesIO(json.dumps(longest).encode())), longest)
