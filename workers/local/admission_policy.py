"""Validate operator-admitted hosted chat models and construct a bounded text-only supplier request."""
from __future__ import annotations

import hashlib
import json
import os
import stat
import re
from dataclasses import dataclass
from decimal import ROUND_CEILING, Decimal
import sys
from typing import Any, Mapping

# Hardcoded route. Nothing below is caller- or manifest-selectable.
ROUTE_HOST = "openrouter.ai"
ROUTE_PATH = "/api/v1/chat/completions"
ROUTE_KEY_ENV = "NOGRA_OPENROUTER_KEY"

LEGACY_ALIAS = "openrouter-haiku45"
LEGACY_MODEL = "anthropic/claude-haiku-4.5"
MODEL_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}/[a-z0-9][a-z0-9._-]{0,95}(?::(?:free|tee))?")
PROVIDER = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}(?:/[a-z0-9][a-z0-9_-]{0,31})?")
POLICY_KEYS = frozenset({
    "model", "provider", "input_usd_per_million", "output_usd_per_million",
    "context_tokens", "max_prompt_bytes", "max_output_tokens",
    "reserve_microusd", "amount_atomic", "provider_name",
})

# Bounds (inclusive).
MAX_PRICE_USD_PER_MILLION = Decimal("1000")
CONTEXT_BOUNDS = (1_024, 2_000_000)
PROMPT_BYTES_BOUNDS = (1, 8_192)
OUTPUT_TOKENS_BOUNDS = (1, 256)
RESERVE_BOUNDS = (1, 10_000_000)  # <= 10 USD per order
AMOUNT_BOUNDS = (1, 9_223_372_036_854_775_807)

# Chat template / role framing overhead. A byte-level BPE never emits more
# tokens than input bytes, so prompt_tokens <= max_prompt_bytes + overhead.
TEMPLATE_OVERHEAD_TOKENS = 64

_PRICE = re.compile(r"(?:0|[1-9][0-9]{0,3})(?:\.[0-9]{0,7}[1-9])?")


class PolicyError(ValueError):
    """Fixed-message rejection. Never echoes operator or caller input."""


@dataclass(frozen=True, slots=True)
class AdmittedPolicy:
    model: str      # canonical upstream id (an alias is resolved at admission)
    provider: str
    provider_name: str
    input_usd_per_million: str
    output_usd_per_million: str
    context_tokens: int
    max_prompt_bytes: int
    max_output_tokens: int
    reserve_microusd: int
    amount_atomic: int

    def as_dict(self) -> dict:
        return {k: getattr(self, k) for k in sorted(POLICY_KEYS)}

    def canonical_json(self) -> str:
        return json.dumps(self.as_dict(), sort_keys=True, separators=(",", ":"), ensure_ascii=True)

    def digest(self) -> str:
        return hashlib.sha256(self.canonical_json().encode("ascii")).hexdigest()


def _price(value: Any) -> str:
    if type(value) is not str or not _PRICE.fullmatch(value):
        raise PolicyError("price must be a canonical decimal string")
    d = Decimal(value)
    if not (Decimal(0) < d <= MAX_PRICE_USD_PER_MILLION):
        raise PolicyError("price out of bounds")
    return value


def _bounded(value: Any, bounds: tuple[int, int], what: str) -> int:
    if type(value) is not int or not bounds[0] <= value <= bounds[1]:  # rejects bool
        raise PolicyError(what + " out of bounds")
    return value


def worst_case_microusd(input_price: str, output_price: str, max_prompt_bytes: int, max_output_tokens: int) -> int:
    """USD per million tokens times tokens equals micro-USD exactly. Rounded up."""
    prompt_tokens = max_prompt_bytes + TEMPLATE_OVERHEAD_TOKENS
    cost = Decimal(input_price) * prompt_tokens + Decimal(output_price) * max_output_tokens
    return int(cost.to_integral_value(rounding=ROUND_CEILING))


def admit_policy(spec: Mapping[str, Any]) -> AdmittedPolicy:
    if not isinstance(spec, Mapping) or set(spec) not in (POLICY_KEYS, POLICY_KEYS - {"provider_name"}):
        raise PolicyError("policy fields rejected")
    model, provider = spec["model"], spec["provider"]
    if type(model) is not str or type(provider) is not str:
        raise PolicyError("model binding rejected")
    canonical = LEGACY_MODEL if model == LEGACY_ALIAS else model
    if not MODEL_ID.fullmatch(canonical) or not PROVIDER.fullmatch(provider):
        raise PolicyError("invalid pinned model or provider")
    if model == LEGACY_ALIAS and provider != "anthropic":
        raise PolicyError("legacy alias provider conflict")
    provider_name = spec.get("provider_name", provider.split("/")[0].replace("-", " "))
    if type(provider_name) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,80}", provider_name):
        raise PolicyError("invalid pinned provider name")
    inp = _price(spec["input_usd_per_million"])
    out = _price(spec["output_usd_per_million"])
    ctx = _bounded(spec["context_tokens"], CONTEXT_BOUNDS, "context_tokens")
    pb = _bounded(spec["max_prompt_bytes"], PROMPT_BYTES_BOUNDS, "max_prompt_bytes")
    mo = _bounded(spec["max_output_tokens"], OUTPUT_TOKENS_BOUNDS, "max_output_tokens")
    reserve = _bounded(spec["reserve_microusd"], RESERVE_BOUNDS, "reserve_microusd")
    amount = _bounded(spec["amount_atomic"], AMOUNT_BOUNDS, "amount_atomic")
    if pb + TEMPLATE_OVERHEAD_TOKENS + mo > ctx:
        raise PolicyError("limits exceed context window")
    if worst_case_microusd(inp, out, pb, mo) > reserve:
        raise PolicyError("reserve below worst-case supplier cost")
    return AdmittedPolicy(canonical, provider, provider_name, inp, out, ctx, pb, mo, reserve, amount)


# ------------------------------------------------------------ request/response
def _json_number(price: str) -> Decimal:
    return Decimal(price)


class _DecimalEncoder(json.JSONEncoder):
    def iterencode(self, o, _one_shot=False):  # emit Decimal exactly, never via float
        if isinstance(o, Decimal):
            yield format(o, "f")
            return
        if isinstance(o, dict):
            yield "{"
            for i, (k, v) in enumerate(o.items()):
                if i:
                    yield ","
                yield json.dumps(k)
                yield ":"
                yield from self.iterencode(v)
            yield "}"
            return
        if isinstance(o, list):
            yield "["
            for i, v in enumerate(o):
                if i:
                    yield ","
                yield from self.iterencode(v)
            yield "]"
            return
        yield json.dumps(o, ensure_ascii=False)


def build_request(policy: AdmittedPolicy, prompt: Any, max_output_tokens: int,
                  env: Mapping[str, str]) -> tuple[str, str, dict, bytes]:
    """Return (host, path, headers, body). Host, path and key name are
    constants, so a manifest cannot redirect the key. The request has no
    tools, modalities, plugins, transforms or fallbacks. Parameter support is
    required, and per-million and per-request prices are capped."""
    if not isinstance(policy, AdmittedPolicy):
        raise PolicyError("policy not admitted")
    if type(prompt) is not str or not prompt.strip():
        raise PolicyError("invalid prompt")
    try:
        size = len(prompt.encode("utf-8", "strict"))
    except UnicodeEncodeError:
        raise PolicyError("invalid prompt") from None
    if size > policy.max_prompt_bytes:
        raise PolicyError("prompt too large")
    if type(max_output_tokens) is not int or not 1 <= max_output_tokens <= policy.max_output_tokens:
        raise PolicyError("invalid output token limit")
    key = env.get(ROUTE_KEY_ENV)
    if type(key) is not str or not key or any(not c.isascii() or not c.isprintable() or c.isspace() for c in key):
        raise PolicyError("provider key missing")
    body = {
        "model": policy.model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_output_tokens,
        "stream": False,
        "transforms": [],
        "usage": {"include": True},
        "provider": {
            "only": [policy.provider],
            "order": [policy.provider],
            "allow_fallbacks": False,
            "require_parameters": True,
            "max_price": {
                "prompt": _json_number(policy.input_usd_per_million),
                "completion": _json_number(policy.output_usd_per_million),
                "request": 0,
                "image": 0,
            },
        },
    }
    raw = "".join(_DecimalEncoder().iterencode(body)).encode("utf-8")
    headers = {"Authorization": "Bearer " + key, "Content-Type": "application/json",
               "Accept": "application/json"}
    return ROUTE_HOST, ROUTE_PATH, headers, raw


def check_response(policy: AdmittedPolicy, raw: bytes, max_output_tokens: int) -> tuple[str, dict]:
    """Check an OpenRouter response against the frozen policy, without I/O."""
    try:
        obj = json.loads(raw, parse_float=Decimal, object_pairs_hook=unique_fields, parse_constant=lambda _: None)
        (choice,) = obj["choices"]
        msg = choice["message"]
        usage = obj["usage"]
        p, c, cost = usage["prompt_tokens"], usage["completion_tokens"], usage.get("cost")
        text = msg["content"]
        reason = choice["finish_reason"]
        returned_model = obj["model"]
        provider = obj.get("provider")
    except (ValueError, KeyError, TypeError):
        raise PolicyError("unexpected vendor response") from None
    if returned_model != policy.model or (provider is not None and
            (not isinstance(provider, str) or provider.casefold() != policy.provider_name.casefold())):
        raise PolicyError("model binding violated")
    if msg.get("tool_calls") or msg.get("role") != "assistant" or msg.get("images") or reason not in ("stop", "length"):
        raise PolicyError("non-text output")
    if not all(type(n) is int and n >= 1 for n in (p, c)):
        raise PolicyError("inconsistent usage")
    if p > policy.max_prompt_bytes + TEMPLATE_OVERHEAD_TOKENS or c > max_output_tokens:
        raise PolicyError("inconsistent usage")
    if type(cost) not in (int, Decimal) or not Decimal(cost).is_finite() or cost < 0:
        raise PolicyError("unknown vendor charge")
    computed = Decimal(policy.input_usd_per_million) * p + Decimal(policy.output_usd_per_million) * c
    if cost > computed / 1_000_000 or computed > policy.reserve_microusd:
        raise PolicyError("over-reserve vendor charge")
    if type(text) is not str or not text.strip() or len(text.encode("utf-8")) > 65536:
        raise PolicyError("empty output")
    return text, {"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c}


def legacy_policy(amount):
    return admit_policy({"model": LEGACY_ALIAS, "provider": "anthropic", "input_usd_per_million": "1",
                         "output_usd_per_million": "5", "context_tokens": 200000, "max_prompt_bytes": 8192,
                         "max_output_tokens": 256, "reserve_microusd": 20000, "amount_atomic": int(amount)})


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise PolicyError("duplicate policy key")
        result[key] = value
    return result


def read_config(path, limit, *, operator_file=False):
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
    with os.fdopen(os.open(path, flags), "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise PolicyError("expected a regular file")
        if operator_file and (info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022):
            raise PolicyError("roster must be operator controlled")
        raw = source.read(limit + 1)
    if len(raw) > limit:
        raise PolicyError("configuration too large")
    return json.loads(raw, object_pairs_hook=unique_fields)


def roster(manifest, catalog, minimum):
    if (type(manifest) is not dict or set(manifest) != {"version", "models"} or type(manifest["version"]) is not int
            or manifest["version"] != 1 or not isinstance(manifest["models"], list) or not 1 <= len(manifest["models"]) <= 64
            or type(catalog) is not dict or catalog.get("version") != 1 or type(catalog.get("models")) is not list):
        raise PolicyError("invalid model roster")
    catalog_models = {}
    for row in catalog["models"]:
        if row.get("kind") == "chat":
            if row["id"] in catalog_models:
                raise PolicyError("duplicate catalog model")
            catalog_models[row["id"]] = row
    admitted = {}
    for entry in manifest["models"]:
        if not isinstance(entry, dict):
            raise PolicyError("invalid roster entry")
        amount = entry.get("amount_atomic")
        if type(amount) is not str or not re.fullmatch(r"[1-9][0-9]{0,18}", amount):
            raise PolicyError("invalid tinybar amount")
        policy = admit_policy({**entry, "amount_atomic": int(amount)})
        item = catalog_models.get(policy.model)
        if (policy.model in admitted or not item or type(item.get("context")) is not int
                or policy.context_tokens > item["context"] or policy.amount_atomic < minimum):
            raise PolicyError("unapproved model, context or amount")
        admitted[policy.model] = policy
    return list(admitted.values())


def exported(policy):
    data = policy.as_dict()
    data["amount_atomic"] = str(policy.amount_atomic)
    return {**data, "policy_json": policy.canonical_json(), "policy_sha256": policy.digest()}


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        if len(args) >= 2 and args[0] == "--legacy":
            policies = [legacy_policy(amount) for amount in args[1:]]
        elif len(args) == 3:
            policies = roster(read_config(args[0], 128*1024, operator_file=True), read_config(args[1], 4*1024*1024), int(args[2]))
        else:
            raise PolicyError("invalid roster arguments")
        print(json.dumps([exported(policy) for policy in policies], separators=(",", ":")))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        sys.exit("Hosted model admission failed.")
