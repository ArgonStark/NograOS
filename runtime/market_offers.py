"""Stage marketplace offer routing and reconcile supplied evidence metadata.

Offers consume owner-supplied capacity records and do not reserve production slots.
The evidence report checks consistency of submitted records. Independent execution,
receipt, delivery and counterparty verification remain the responsibility of the
settlement and execution services.
"""
import argparse
from copy import deepcopy
import hashlib
import json
import re
import time

from compute_lease import read_input

KINDS = {"ai-task", "inference", "compute"}
EVIDENCE = {"measured", "supplier"}  # Advertised-only capacity is never accepted.
PROVENANCE = {"local", "external"}
NETWORK = "hedera:mainnet"
HBAR = "0.0.0"
MAX_ATOMIC = 9223372036854775807
MAX_EVIDENCE_AGE_SECS = 300
ACCOUNT = re.compile(r"^0\.0\.[1-9][0-9]{0,15}$")
ORDER = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
TX = re.compile(r"0\.0\.[1-9][0-9]{0,15}@[1-9][0-9]{0,18}\.[0-9]{9}")
CONSENSUS = re.compile(r"[1-9][0-9]{0,18}\.[0-9]{9}")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
SCOPE = "local_staging"
LEGACY_KEYS = {"policy", "model", "max_prompt_bytes", "max_output_tokens", "min_delivery_window_secs",
               "max_delivery_window_secs", "estimated_seconds", "estimated_cost_atomic", "quote_amount_atomic"}


def binding(value):
    """Deterministic SHA-256 over canonical JSON."""
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)
    return hashlib.sha256(data.encode()).hexdigest()


def redact(account):
    return "acct:" + hashlib.sha256(account.encode()).hexdigest()[:16]


def atomic(value, positive=True):
    if not isinstance(value, str) or not re.fullmatch(r"0|[1-9][0-9]{0,18}", value):
        raise ValueError("atomic amount must be a decimal string")
    n = int(value)
    if n > MAX_ATOMIC or (positive and n == 0):
        raise ValueError("atomic amount out of range")
    return n


def _int(value, low, high, name):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"invalid {name}")
    return value


def validate_offer(offer):
    """Return a normalized offer or raise ValueError."""
    if not isinstance(offer, dict):
        raise ValueError("offer must be an object")
    required = {"offer_id", "kind", "provenance", "route", "asset", "price_atomic", "base_cost_atomic",
                "valid_until_unix_s", "capacity", "evidence", "supplier_ready"}
    if set(offer) - required - {"terms"} or required - set(offer):
        raise ValueError("unexpected offer fields")
    if not isinstance(offer["offer_id"], str) or not ORDER.fullmatch(offer["offer_id"]):
        raise ValueError("invalid offer id")
    if (not isinstance(offer["kind"], str) or offer["kind"] not in KINDS
            or not isinstance(offer["provenance"], str) or offer["provenance"] not in PROVENANCE):
        raise ValueError("invalid kind or provenance")
    route = offer["route"]
    if not isinstance(route, dict) or set(route) != {"model", "worker"} or not all(
            isinstance(route[k], str) and 0 < len(route[k]) <= 64 for k in route):
        raise ValueError("route must name one model and one worker")
    if offer["asset"] != HBAR:
        raise ValueError("only native HBAR offers are supported")
    price = atomic(offer["price_atomic"])
    base = atomic(offer["base_cost_atomic"], positive=False)
    _int(offer["valid_until_unix_s"], 1, 2**40, "validity")
    cap = offer["capacity"]
    if not isinstance(cap, dict) or set(cap) != {"slots_free", "cpu_millis", "ram_mib", "max_seconds"}:
        raise ValueError("invalid capacity")
    _int(cap["slots_free"], 0, 1024, "slots")
    _int(cap["cpu_millis"], 0, 1 << 20, "cpu")
    _int(cap["ram_mib"], 0, 1 << 24, "ram")
    _int(cap["max_seconds"], 1, 86400, "max seconds")
    if offer["kind"] == "compute" and (cap["cpu_millis"] == 0 or cap["ram_mib"] == 0):
        raise ValueError("compute offers need a CPU and RAM signal")
    ev = offer["evidence"]
    if not isinstance(ev, dict) or set(ev) != {"source", "observed_unix_s", "sha256"}:
        raise ValueError("invalid evidence")
    if not isinstance(ev["source"], str) or ev["source"] not in EVIDENCE:
        raise ValueError("unverified advertised capacity is rejected")
    if ev["source"] == "measured" and offer["provenance"] != "local":
        raise ValueError("external capacity cannot be locally measured")
    _int(ev["observed_unix_s"], 1, 2**40, "observation")
    if not isinstance(ev["sha256"], str) or not HEX64.fullmatch(ev["sha256"]):
        raise ValueError("evidence must carry a digest")
    if type(offer["supplier_ready"]) is not bool:
        raise ValueError("supplier readiness must be explicit")
    if base > price:
        raise ValueError("price below base cost")
    normalized = deepcopy({k: offer[k] for k in required})
    normalized["terms"] = deepcopy(offer.get("terms"))
    normalized["offer_sha256"] = binding(normalized)
    return normalized


def legacy_inference_offer(policy, route, evidence, valid_until, capacity, provenance="local"):
    """Wrap the old text-inference quote terms without altering any of them."""
    if not isinstance(policy, dict) or set(policy) != LEGACY_KEYS:
        raise ValueError("unexpected legacy quote terms")
    if not isinstance(route, dict) or route.get("model") != policy["model"]:
        raise ValueError("route model must match the quote policy")
    return validate_offer({
        "offer_id": "text-inference-" + binding(policy)[:16], "kind": "inference",
        "provenance": provenance, "route": route, "asset": HBAR,
        "price_atomic": policy["quote_amount_atomic"], "base_cost_atomic": policy["estimated_cost_atomic"],
        "valid_until_unix_s": valid_until, "capacity": capacity, "evidence": evidence,
        "supplier_ready": True, "terms": dict(policy),
    })


def _live(offer, now):
    return (offer["supplier_ready"] and offer["capacity"]["slots_free"] > 0
            and now < offer["valid_until_unix_s"]
            and 0 <= now - offer["evidence"]["observed_unix_s"] <= MAX_EVIDENCE_AGE_SECS)


def catalog(offers, now):
    """Executable projection: one independent entry per (model, worker) route."""
    _int(now, 1, 2**40, "clock")
    entries, seen = [], set()
    for raw in offers:
        try:
            offer = validate_offer(raw)
        except (ValueError, TypeError, RecursionError):
            continue
        key = (offer["kind"], offer["route"]["model"], offer["route"]["worker"])
        if key in seen or not _live(offer, now):
            continue
        seen.add(key)
        entries.append({
            "offer_id": offer["offer_id"], "kind": offer["kind"], "provenance": offer["provenance"],
            "model": offer["route"]["model"], "worker": offer["route"]["worker"],
            "asset": HBAR, "price_atomic": offer["price_atomic"],
            "valid_until_unix_s": offer["valid_until_unix_s"], "evidence_source": offer["evidence"]["source"],
            "cpu_millis": offer["capacity"]["cpu_millis"], "ram_mib": offer["capacity"]["ram_mib"],
            "max_seconds": offer["capacity"]["max_seconds"], "terms": offer["terms"],
            "offer_sha256": offer["offer_sha256"],
        })
    entries.sort(key=lambda e: (e["kind"], e["model"], e["worker"], e["offer_id"]))
    return {"version": 1, "scope": SCOPE, "as_of_unix_s": now, "offers": entries, "catalog_sha256": binding(entries)}


def admit(raw_offer, request, now):
    """Admit a structured buyer request against one offer. Returns a quote, never a payment."""
    _int(now, 1, 2**40, "clock")
    offer = validate_offer(raw_offer)
    need = {"order_id", "buyer", "model", "worker", "max_amount_atomic", "deadline_unix_s",
            "seconds", "cpu_millis", "ram_mib", "buyer_ready"}
    if not isinstance(request, dict) or set(request) != need:
        return {"state": "invalid"}
    if (not isinstance(request["order_id"], str) or not ORDER.fullmatch(request["order_id"])
            or not isinstance(request["buyer"], str) or not ACCOUNT.fullmatch(request["buyer"])):
        return {"state": "invalid"}
    if request["buyer_ready"] is not True:
        return {"state": "buyer_not_ready"}
    if not offer["supplier_ready"]:
        return {"state": "supplier_not_ready"}
    if (request["model"], request["worker"]) != (offer["route"]["model"], offer["route"]["worker"]):
        return {"state": "route_mismatch"}
    cap = offer["capacity"]
    try:
        limit = atomic(request["max_amount_atomic"])
        seconds = _int(request["seconds"], 1, 86400, "seconds")
        cpu = _int(request["cpu_millis"], 0, 1 << 20, "cpu")
        ram = _int(request["ram_mib"], 0, 1 << 24, "ram")
        deadline = _int(request["deadline_unix_s"], 1, 2**40, "deadline")
    except ValueError:
        return {"state": "invalid"}
    if cap["slots_free"] < 1 or cpu > cap["cpu_millis"] or ram > cap["ram_mib"] or seconds > cap["max_seconds"]:
        return {"state": "capacity_exhausted"}
    if not _live(offer, now) or deadline > offer["valid_until_unix_s"] or deadline < now + seconds:
        return {"state": "expired"}
    if int(offer["price_atomic"]) > limit:
        return {"state": "price_cap_exceeded"}
    quote = {"order_id": request["order_id"], "buyer_digest": redact(request["buyer"]),
             "offer_sha256": offer["offer_sha256"], "network": NETWORK, "asset": HBAR,
             "amount_atomic": offer["price_atomic"], "base_cost_atomic": offer["base_cost_atomic"],
             "deadline_unix_s": deadline, "model": request["model"], "worker": request["worker"]}
    return {"state": "quoted", "scope": SCOPE, "quote": quote, "binding_sha256": binding(quote)}


def _receipt(r, kind):
    keys = {"kind", "status", "network", "asset", "order_id", "transaction_id", "payer", "recipient",
            "amount_atomic", "consensus_timestamp", "ref"}
    if not isinstance(r, dict) or set(r) != keys or r["kind"] != kind or r["status"] != "confirmed":
        return None
    if (r["network"] != NETWORK or r["asset"] != HBAR or not isinstance(r["transaction_id"], str)
            or not TX.fullmatch(r["transaction_id"])):
        return None
    if not all(isinstance(r[k], str) and ACCOUNT.fullmatch(r[k]) for k in ("payer", "recipient")):
        return None
    if (r["payer"] == r["recipient"] or not isinstance(r["consensus_timestamp"], str)
            or not CONSENSUS.fullmatch(r["consensus_timestamp"])):
        return None
    try:
        atomic(r["amount_atomic"])
    except ValueError:
        return None
    return r


def economics_report(admission, revenue, inputs, counterparty, deliverable, project_wallets,
                     builder_accounts, seen_transactions=()):
    """Redacted consistency report for one staged admission and submitted references."""
    quote = admission.get("quote") if isinstance(admission, dict) else None
    invalid = {"scope": SCOPE, "label": "invalid_admission", "problems": ["admission_binding"]}
    if (not isinstance(quote, dict) or admission.get("state") != "quoted" or admission.get("scope") != SCOPE
            or set(quote) != {"order_id", "buyer_digest", "offer_sha256", "network", "asset", "amount_atomic",
                              "base_cost_atomic", "deadline_unix_s", "model", "worker"}
            or not all(isinstance(value, (str, int)) for value in quote.values())
            or quote["network"] != NETWORK or quote["asset"] != HBAR
            or binding(quote) != admission.get("binding_sha256")):
        return invalid
    try:
        atomic(quote["amount_atomic"])
        atomic(quote["base_cost_atomic"], positive=False)
    except ValueError:
        return invalid
    order_id, problems = quote["order_id"], []
    wallets, builders = set(project_wallets), set(builder_accounts) | set(project_wallets)
    seen = set(seen_transactions)

    rev = _receipt(revenue, "buyer_payment")
    if rev is None:
        problems.append("revenue_unverified")
    else:
        if rev["order_id"] != order_id:
            problems.append("revenue_order_mismatch")
        if redact(rev["payer"]) != quote["buyer_digest"]:
            problems.append("buyer_mismatch")
        if rev["payer"] in builders:
            problems.append("buyer_is_builder")
        if rev["recipient"] not in wallets:
            problems.append("receiver_not_project_wallet")
        if rev["amount_atomic"] != quote["amount_atomic"]:
            problems.append("amount_mismatch")
        if rev["transaction_id"] in seen:
            problems.append("replayed_transaction")
        seen.add(rev["transaction_id"])

    cost_items, actual = [], 0
    for item in inputs or ():
        r = _receipt(item, "input_payment")
        if r is None:
            problems.append("input_unverified")
            continue
        if r["order_id"] != order_id:
            problems.append("input_order_mismatch")
        elif r["payer"] not in wallets or r["recipient"] in builders:
            problems.append("input_not_external_purchase")
        elif r["transaction_id"] in seen:
            problems.append("replayed_transaction")
        else:
            seen.add(r["transaction_id"])
            actual += int(r["amount_atomic"])
            cost_items.append({"reference_sha256": binding(r["transaction_id"]), "amount_atomic": r["amount_atomic"],
                               "supplier": redact(r["recipient"])})
    if not cost_items:
        problems.append("no_paid_input")

    cp_ok = (isinstance(counterparty, dict) and counterparty.get("order_id") == order_id
             and rev is not None and counterparty.get("account") == rev["payer"]
             and counterparty.get("account") not in builders
             and isinstance(counterparty.get("sha256"), str) and HEX64.fullmatch(counterparty["sha256"]))
    if not cp_ok:
        problems.append("counterparty_unproved")
    dl_ok = (isinstance(deliverable, dict) and deliverable.get("order_id") == order_id
             and deliverable.get("offer_sha256") == quote["offer_sha256"]
             and isinstance(deliverable.get("sha256"), str) and HEX64.fullmatch(deliverable["sha256"]))
    if not dl_ok:
        problems.append("delivery_unproved")

    problems = sorted(set(problems))
    return {
        "scope": SCOPE,
        "order_id": order_id,
        "binding_sha256": admission["binding_sha256"],
        "label": "metadata_consistent" if not problems else ("quote_only" if rev is None else "unverified"),
        "hedera_most_profitable_agent_ready": False,
        "ledger": {
            "reported_revenue": None if rev is None else {"reference_sha256": binding(rev["transaction_id"]),
                                                          "amount_atomic": rev["amount_atomic"],
                                                          "buyer": redact(rev["payer"])},
            "reported_costs": cost_items,
            "base_cost_atomic": quote["base_cost_atomic"],
            "reported_cost_atomic": str(actual),
            "actual_cost_atomic": None,
            "margin_atomic": None,
        },
        "missing": ["trusted_consensus_receipts", "independent_counterparty_proof", "delivery_verification"],
        "problems": problems,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--as-of", type=int, help="override the clock for a staging fixture")
    commands = parser.add_subparsers(dest="command", required=True)
    parse_catalog = commands.add_parser("catalog", help="project a local JSON array of supplied offers")
    parse_catalog.add_argument("offers")
    parse_admission = commands.add_parser("admit", help="quote one supplied offer without reserving it")
    parse_admission.add_argument("offer")
    parse_admission.add_argument("request")
    args = parser.parse_args(argv)
    now = int(time.time()) if args.as_of is None else args.as_of
    try:
        if args.command == "catalog":
            offers = read_input(args.offers)
            if not isinstance(offers, list):
                raise ValueError("invalid catalog input")
            output = catalog(offers, now)
        else:
            output = admit(read_input(args.offer), read_input(args.request), now)
    except (OSError, ValueError, TypeError, RecursionError):
        output = {"state": "invalid_input"}
    print(json.dumps({"scope": SCOPE, **output}, sort_keys=True))
    return int(output.get("state", "quoted") != "quoted")


if __name__ == "__main__":
    raise SystemExit(main())
