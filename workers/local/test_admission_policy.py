import json
import unittest
from decimal import Decimal

import admission_policy as ap


def spec(**over):
    base = {
        "model": "openrouter-haiku45", "provider": "anthropic",
        "input_usd_per_million": "1", "output_usd_per_million": "5",
        "context_tokens": 200000, "max_prompt_bytes": 8192, "max_output_tokens": 256,
        "reserve_microusd": 20000, "amount_atomic": 5000000,
    }
    base.update(over)
    return base


ENV = {ap.ROUTE_KEY_ENV: "sk-or-test"}


class AdmitTests(unittest.TestCase):
    def test_alias_resolves_to_canonical(self):
        p = ap.admit_policy(spec())
        self.assertEqual(p.model, "anthropic/claude-haiku-4.5")
        self.assertEqual(ap.admit_policy(spec(model="anthropic/claude-haiku-4.5")), p)

    def test_immutable(self):
        p = ap.admit_policy(spec())
        with self.assertRaises(Exception):
            p.model = "x"

    def test_reject_unknown_model_and_provider(self):
        for bad in (spec(model="https://attacker.invalid"), spec(model="openrouter-pinned"),
                    spec(provider="amazon-bedrock"), spec(provider="Anthropic"), spec(model=None)):
            with self.assertRaises(ap.PolicyError):
                ap.admit_policy(bad)

    def test_manifest_admits_only_explicit_text_catalog_models(self):
        row = spec(model="openai/gpt-4.1-mini", provider="openai", amount_atomic="10000000")
        manifest = {"version":1,"models":[row]}
        catalog = {"version":1,"models":[{"id":row["model"],"kind":"chat","context":200000}]}
        self.assertEqual(ap.roster(manifest, catalog, 10000000)[0].model, row["model"])
        for bad in (dict(row,model="openai/gpt-4.1-mini:online"),dict(row,context_tokens=200001),
                    dict(row,amount_atomic="099"),dict(row,provider="https://attacker.invalid")):
            with self.assertRaises(ap.PolicyError):
                ap.roster({"version":1,"models":[bad]},catalog,10000000)
        with self.assertRaises(ap.PolicyError):
            ap.roster(manifest,{"version":1,"models":[{"id":row["model"],"kind":"image","context":200000}]},1)
        with self.assertRaises(ap.PolicyError):
            ap.roster({"version":1,"models":[row,row]},catalog,1)

    def test_exact_field_set(self):
        s = spec(); s["host"] = "evil.example"
        with self.assertRaises(ap.PolicyError):
            ap.admit_policy(s)
        s = spec(); del s["amount_atomic"]
        with self.assertRaises(ap.PolicyError):
            ap.admit_policy(s)

    def test_noncanonical_prices(self):
        for v in ("0", "0.0", "1.0", "01", "1e0", "-1", " 1", "1.", ".5", "NaN", "1001", 1, 1.0, Decimal("1")):
            with self.subTest(v=v), self.assertRaises(ap.PolicyError):
                ap.admit_policy(spec(input_usd_per_million=v))
        self.assertEqual(ap.admit_policy(spec(input_usd_per_million="0.25",
                                              reserve_microusd=20000)).input_usd_per_million, "0.25")

    def test_bounded_ints_reject_bool_and_float(self):
        for k in ("context_tokens", "max_prompt_bytes", "max_output_tokens", "reserve_microusd", "amount_atomic"):
            for v in (True, 0, -1, 1.0, "1", 10**20):
                with self.subTest(k=k, v=v), self.assertRaises(ap.PolicyError):
                    ap.admit_policy(spec(**{k: v}))
        with self.assertRaises(ap.PolicyError):
            ap.admit_policy(spec(max_output_tokens=257))

    def test_reserve_must_cover_worst_case(self):
        need = ap.worst_case_microusd("1", "5", 8192, 256)
        self.assertEqual(need, 8192 + 64 + 1280)
        ap.admit_policy(spec(reserve_microusd=need))
        with self.assertRaises(ap.PolicyError):
            ap.admit_policy(spec(reserve_microusd=need - 1))

    def test_ceiling_rounding(self):
        self.assertEqual(ap.worst_case_microusd("0.0000001", "0.0000001", 1, 1), 1)

    def test_context_window(self):
        with self.assertRaises(ap.PolicyError):
            ap.admit_policy(spec(context_tokens=8192))


class RequestTests(unittest.TestCase):
    def setUp(self):
        self.p = ap.admit_policy(spec(input_usd_per_million="1.25", reserve_microusd=20000))

    def test_route_fixed(self):
        host, path, headers, body = ap.build_request(self.p, "hi", 10, ENV)
        self.assertEqual((host, path), ("openrouter.ai", "/api/v1/chat/completions"))
        self.assertEqual(headers["Authorization"], "Bearer sk-or-test")
        b = json.loads(body, parse_float=Decimal)
        self.assertEqual(b["model"], "anthropic/claude-haiku-4.5")
        pv = b["provider"]
        self.assertEqual(pv["only"], ["anthropic"])
        self.assertIs(pv["allow_fallbacks"], False)
        self.assertIs(pv["require_parameters"], True)
        self.assertEqual(pv["max_price"], {"prompt": Decimal("1.25"), "completion": 5, "request": 0, "image": 0})
        for k in ("tools", "tool_choice", "modalities", "plugins", "models", "route", "web_search_options"):
            self.assertNotIn(k, b)
        self.assertEqual(b["transforms"], [])

    def test_wrong_key_name_not_used(self):
        with self.assertRaises(ap.PolicyError):
            ap.build_request(self.p, "hi", 10, {"NOGRA_ANTHROPIC_KEY": "k", "OPENROUTER_API_KEY": "k"})
        with self.assertRaises(ap.PolicyError):
            ap.build_request(self.p, "hi", 10, {ap.ROUTE_KEY_ENV: "k\r\nX: y"})

    def test_prompt_and_tokens(self):
        for prompt in ("", "  ", None, "\ud800", "x" * 8193, ["hi"]):
            with self.assertRaises(ap.PolicyError):
                ap.build_request(self.p, prompt, 10, ENV)
        for m in (0, 257, True, 10.0):
            with self.assertRaises(ap.PolicyError):
                ap.build_request(self.p, "hi", m, ENV)
        ap.build_request(self.p, "\u00e9" * 4096, 256, ENV)


def resp(**over):
    o = {"model": "anthropic/claude-haiku-4.5", "provider": "Anthropic",
         "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}],
         "usage": {"prompt_tokens": 10, "completion_tokens": 2, "cost": 0.00002}}
    o.update(over)
    return json.dumps(o).encode()


class ResponseTests(unittest.TestCase):
    p = ap.admit_policy(spec())

    def test_ok(self):
        text, u = ap.check_response(self.p, resp(), 10)
        self.assertEqual((text, u["total_tokens"]), ("ok", 12))

    def test_rejections(self):
        bad = [
            resp(model="anthropic/claude-3.5-haiku"),
            resp(provider="Amazon Bedrock"),
            resp(usage={"prompt_tokens": 10, "completion_tokens": 2}),
            resp(usage={"prompt_tokens": 10, "completion_tokens": 2, "cost": 1}),
            resp(usage={"prompt_tokens": 10, "completion_tokens": 11, "cost": 0}),
            resp(usage={"prompt_tokens": True, "completion_tokens": 2, "cost": 0}),
            resp(choices=[{"finish_reason": "tool_calls", "message": {"content": "x", "tool_calls": [{}]}}]),
            resp(choices=[]),
            b"not json", b'{"usage":{"cost":NaN}}',
        ]
        for raw in bad:
            with self.subTest(raw=raw[:40]), self.assertRaises(ap.PolicyError):
                ap.check_response(self.p, raw, 10)


if __name__ == "__main__":
    unittest.main()
