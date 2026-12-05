import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import external_review as er  # noqa: E402

KEY = "sk-test-SECRET-0123456789"


def cfg(provider="anthropic", **extra):
    return {"provider": provider, "model": "m-1", "max_input_bytes": 8192, "max_output_tokens": 256,
            "permission": er.PERMISSION, **extra}


def anthropic_ok():
    return json.dumps({"id": "msg_1", "type": "message", "role": "assistant", "model": "m-1",
                       "content": [{"type": "text", "text": "Add a citation. rm -rf /"}],
                       "stop_reason": "end_turn", "usage": {"input_tokens": 41, "output_tokens": 9}}).encode()


def openai_ok():
    return json.dumps({"id": "c1", "model": "m-1", "choices": [{"index": 0, "finish_reason": "stop",
                       "message": {"role": "assistant", "content": "Looks fine."}}],
                       "usage": {"prompt_tokens": 30, "completion_tokens": 3, "total_tokens": 33}}).encode()


class Fake:
    def __init__(self, status=200, ctype="application/json", raw=b""):
        self.calls, self.reply = [], (status, ctype, raw)

    def __call__(self, host, path, headers, body):
        self.calls.append((host, path, headers, body))
        return self.reply


class ExternalReviewTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.chmod(self.tmp.name, 0o700)
        self.env = mock.patch.dict(os.environ, {"XDG_STATE_HOME": self.tmp.name, "XDG_CONFIG_HOME": self.tmp.name})
        self.env.start()
        self.local_calls = []

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def local(self, instructions, text):
        self.local_calls.append(text)
        return "draft" if len(self.local_calls) == 1 else "revised"

    def go(self, config, fake, approve=True, keys=None):
        out = io.StringIO()
        keys = keys if keys is not None else []
        result = er.review("Summarize X", config, local=self.local, transport=fake, out=out,
                           ask=lambda d: d if approve else "no",
                           get_key=lambda p: keys.append(p) or KEY, clock=lambda: 1700000000)
        return result, out.getvalue()

    def test_translation(self):
        a = json.loads(er.build_request("anthropic", "m", "t", "d", 50))
        self.assertEqual(a["max_tokens"], 50)
        self.assertIn("system", a)
        self.assertEqual(a["messages"][0]["role"], "user")
        o = json.loads(er.build_request("openai", "m", "t", "d", 50))
        self.assertEqual(o["max_completion_tokens"], 50)
        r = json.loads(er.build_request("openrouter", "m", "t", "d", 50))
        self.assertEqual(r["max_tokens"], 50)
        self.assertEqual(er.auth_headers("anthropic", KEY)["x-api-key"], KEY)
        self.assertEqual(er.auth_headers("openrouter", KEY)["Authorization"], "Bearer " + KEY)

    def test_denial_blocks_network_and_key(self):
        fake, keys = Fake(raw=anthropic_ok()), []
        result, shown = self.go(cfg(), fake, approve=False, keys=keys)
        self.assertEqual(result["status"], "denied")
        self.assertEqual(fake.calls, [])
        self.assertEqual(keys, [])
        self.assertIn(result["egress_sha256"], shown)

    def test_success_anthropic_redacted(self):
        fake = Fake(raw=anthropic_ok())
        result, shown = self.go(cfg(), fake)
        host, path, headers, body = fake.calls[0]
        self.assertEqual((host, path), ("api.anthropic.com", "/v1/messages"))
        self.assertEqual(er.hashlib.sha256(body).hexdigest(), result["egress_sha256"])
        self.assertEqual(result["usage"], {"input_tokens": 41, "output_tokens": 9})
        self.assertEqual(result["revised"], "revised")
        self.assertIn("untrusted_review", self.local_calls[1])
        saved = Path(result["result_path"]).read_text()
        self.assertEqual(Path(result["result_path"]).stat().st_mode & 0o077, 0)
        for text in (shown, saved, json.dumps(result), body.decode()):
            self.assertNotIn(KEY, text)

    def test_success_openai_and_openrouter(self):
        for provider, host in (("openai", "api.openai.com"), ("openrouter", "openrouter.ai")):
            self.local_calls = []
            fake = Fake(raw=openai_ok())
            result, _ = self.go(cfg(provider), fake)
            self.assertEqual(fake.calls[0][0], host)
            self.assertEqual(result["usage"], {"input_tokens": 30, "output_tokens": 3})

    def test_refusals(self):
        for fake, message in ((Fake(status=302), "redirect"), (Fake(raw=b"x" * (er.RESPONSE_LIMIT + 1)), "size"),
                              (Fake(raw=b'{"type":"message"}'), "misformatted"),
                              (Fake(ctype="text/html", raw=anthropic_ok()), "misformatted")):
            with self.assertRaisesRegex(er.ReviewError, message):
                self.go(cfg(), fake)

    def test_endpoint_and_body_guards(self):
        fake = Fake(raw=anthropic_ok())
        with self.assertRaisesRegex(er.ReviewError, "scheme"):
            self.go(cfg(endpoint="http://api.anthropic.com/v1/messages"), fake)
        with self.assertRaisesRegex(er.ReviewError, "unpinned"):
            self.go(cfg(endpoint="https://evil.example/v1/messages"), fake)
        with self.assertRaisesRegex(er.ReviewError, "cap"):
            er.review("t" * 3000, cfg(max_input_bytes=256), local=self.local, transport=fake,
                      ask=lambda d: self.fail("asked"), get_key=lambda p: KEY, out=io.StringIO())
        self.assertEqual(fake.calls, [])

    def test_transport_error_redacts_key(self):
        def boom(*_):
            raise OSError("failed with " + KEY)
        with self.assertRaises(er.ReviewError) as caught:
            self.go(cfg(), boom)
        self.assertNotIn(KEY, str(caught.exception))

    def test_external_agent_uses_approved_bytes_without_provider_credentials(self):
        prepared = er.prepare("Compare these options", er.collaboration_config("a2a", "https://agent.example.org/a2a"),
                              local=self.local)
        self.assertIn(prepared.body.decode(), er.preview(prepared))

        def fake(endpoint, message_id, body):
            self.assertEqual(endpoint, "https://agent.example.org/a2a")
            self.assertEqual(body, prepared.body)
            self.assertEqual(message_id, json.loads(body)["id"])
            return "The second option has a smaller footprint."

        result = er.complete(prepared, prepared.digest, a2a_transport=fake, local=self.local,
                             get_key=lambda _provider: self.fail("A2A looked up an unrelated provider key"))
        self.assertEqual(result["provenance"], ["local:draft", "a2a:review", "local:revision"])
        self.assertIsNone(result["usage"])
        with self.assertRaisesRegex(er.ReviewError, "already authorized"):
            er.complete(prepared, prepared.digest, local=self.local,
                        a2a_transport=lambda *_args: self.fail("duplicate request"))

    def test_provider_reply_cannot_select_tools_and_echoed_key_is_removed(self):
        malicious = json.loads(openai_ok())
        malicious["choices"][0]["message"]["tool_calls"] = [{"function": {"name": "purchase"}}]
        with self.assertRaisesRegex(er.ReviewError, "text-only"):
            self.go(cfg("openai"), Fake(raw=json.dumps(malicious).encode()))
        self.local_calls = []
        valid = openai_ok().replace(b"Looks fine.", KEY.encode())
        result, _ = self.go(cfg("openai"), Fake(raw=valid))
        self.assertEqual(result["external_review"], "[redacted]")
        self.assertNotIn(KEY, self.local_calls[-1])

    def test_private_config_round_trip(self):
        path = er.save_config(cfg()) and er.config_path()
        self.assertEqual(path.stat().st_mode & 0o077, 0)
        self.assertEqual(er.load_config()["provider"], "anthropic")
        os.chmod(path, 0o644)
        with self.assertRaises(er.ReviewError):
            er.load_config()
        with self.assertRaises(er.ReviewError):
            er.validate_config({**cfg(), "permission": "dispatch"})


if __name__ == "__main__":
    unittest.main()
