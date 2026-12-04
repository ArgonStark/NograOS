"""Report delivered, paid HBAR sales using a local operator evidence manifest."""
import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import posixpath
import re
import sqlite3
import subprocess
import sys
from urllib.parse import parse_qsl, unquote, urlsplit


SCOPES = ("independent", "fixture", "internal", "test", "unknown")
ORDER = re.compile(r"[A-Za-z0-9_-]{1,64}")
TX = re.compile(r"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.[1-9][0-9]*)@[1-9][0-9]*\.[0-9]{9}")
UINT = re.compile(r"(?:0|[1-9][0-9]{0,18})")
MAX_ATOMIC = 2**63 - 1
MIRROR_HOST = "mainnet-public.mirrornode.hedera.com"
TRANSACTION_PATH = "/api/v1/transactions/"
MIRROR_DETAIL = f"https://{MIRROR_HOST}{TRANSACTION_PATH}"


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON field")
        result[key] = value
    return result


def decode(text):
    return json.loads(text, object_pairs_hook=unique_fields)


def atomic(value):
    if not isinstance(value, str) or not UINT.fullmatch(value) or int(value) > MAX_ATOMIC:
        raise ValueError("expected a canonical nonnegative tinybar string")
    return int(value)


def reference(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 512:
        raise ValueError("expected a nonempty evidence reference")
    return value


class EvidenceConflict(ValueError):
    """Local accounting records require reconciliation."""


def allocation_reference(value):
    """Canonicalize official Mirror detail references, leaving other evidence labels opaque."""
    ref = reference(value)
    if MIRROR_HOST not in ref.lower():
        return ref
    try:
        url = urlsplit(ref)
    except ValueError:
        # An unrelated label may contain a Mirror URL as text.
        if not ref.lower().startswith(MIRROR_DETAIL):
            return ref
        raise EvidenceConflict("Invalid Mirror transaction reference.") from None
    if (url.hostname or "").rstrip(".") != MIRROR_HOST:
        return ref
    decoded_path = unquote(url.path)
    if not (decoded_path.startswith(TRANSACTION_PATH) or posixpath.normpath(decoded_path).startswith(TRANSACTION_PATH)):
        return ref
    invalid = "Invalid Mirror transaction reference. Supply one transaction ID, one nonce and one scheduled flag."
    if (url.scheme != "https" or url.netloc.lower() not in (MIRROR_HOST, MIRROR_HOST + ":443")
            or "#" in ref or any(c.isspace() for c in ref) or not url.path.startswith(TRANSACTION_PATH)):
        raise EvidenceConflict(invalid)
    mirror_id = url.path.removeprefix(TRANSACTION_PATH)
    parts = mirror_id.split("-")
    if len(parts) != 3 or not TX.fullmatch(f"{parts[0]}@{parts[1]}.{parts[2]}"):
        raise EvidenceConflict(invalid)
    try:
        pairs = parse_qsl(url.query, strict_parsing=True, keep_blank_values=True, max_num_fields=2)
    except ValueError:
        raise EvidenceConflict(invalid) from None
    selectors = dict(pairs)
    if (set(selectors) != {"nonce", "scheduled"} or not re.fullmatch(r"0|[1-9][0-9]*", selectors["nonce"])
            or selectors["scheduled"] not in ("true", "false")):
        raise EvidenceConflict(invalid)
    return f"{MIRROR_DETAIL}{mirror_id}?nonce={selectors['nonce']}&scheduled={selectors['scheduled']}"


def coverage(data, used_items, owner):
    if data is None:
        return {"complete": False, "coverage_ref": None, "items": [], "recorded_atomic": None}
    if not isinstance(data, dict) or type(data.get("complete")) is not bool or not isinstance(data.get("items"), list):
        raise ValueError("invalid expense coverage")
    ref = reference(data["coverage_ref"]) if data["complete"] or data.get("coverage_ref") is not None else None
    items = {}
    for item in data["items"]:
        item_id = reference(item["id"])
        amount = atomic(item["amount_atomic"])
        entry = {"id": item_id, "amount_atomic": str(amount), "ref": allocation_reference(item["ref"])}
        if used_items.setdefault(item_id, owner) != owner or items.setdefault(item_id, entry) != entry:
            raise ValueError("conflicting expense item ID")
    total = sum(int(item["amount_atomic"]) for item in items.values())
    return {"complete": data["complete"], "coverage_ref": ref, "items": list(items.values()),
            "recorded_atomic": str(total) if items or data["complete"] else None}


def is_buyer_payment_item(item):
    prefix = "buyer-payment:hedera:mainnet:"
    tx = item["id"].removeprefix(prefix)
    if tx == item["id"] or not TX.fullmatch(tx):
        return False
    payer, timestamp = tx.split("@")
    mirror_id = payer + "-" + timestamp.replace(".", "-")
    return item["ref"] == f"{MIRROR_DETAIL}{mirror_id}?nonce=0&scheduled=false"


def check_buyer_payment_aliases(items):
    verified_refs, allocation_refs = set(), set()
    for item in items:
        if is_buyer_payment_item(item):
            verified_refs.add(item["ref"])
        else:
            allocation_refs.add(item["ref"])
    if verified_refs & allocation_refs:
        raise EvidenceConflict("Reconcile the existing allocation with the buyer-payment item for the same Mirror transaction.")


def load_evidence(manifest, used_items):
    if type(manifest["version"]) is not int or manifest["version"] != 1 or not isinstance(manifest["sales"], list):
        raise ValueError("expected a version 1 sales manifest")
    records = {}
    for row in manifest["sales"]:
        key = (row["order_id"], row["transaction_id"])
        if not ORDER.fullmatch(key[0]) or not TX.fullmatch(key[1]):
            raise ValueError("invalid evidence identifiers")
        buyer = row.get("classification", "unknown")
        if buyer not in SCOPES:
            raise ValueError("invalid buyer classification")
        ref = row.get("classification_ref")
        record = {"classification": buyer if ref else "unknown",
                  "classification_ref": reference(ref) if ref is not None else None}
        for kind in ("costs", "refunds"):
            record[kind] = coverage(row.get(kind), used_items, (*key, kind))
        if records.setdefault(key, record) != record:
            raise ValueError("conflicting evidence for an order and transaction")
    return records


def matched_receipt(row):
    """Return only the validated monetary fields, keeping source and result text local."""
    order_id, tx, request, snapshot, result, quote, receipt = row
    try:
        if not ORDER.fullmatch(order_id) or not (tx_id := TX.fullmatch(tx)):
            return None
        request, snapshot, result, quote, receipt = map(decode, (request, snapshot, result, quote, receipt))
        if any(record["order_id"] != order_id for record in (request, snapshot, result, receipt)):
            return None
        if type(request["version"]) is not int or request["version"] != 1 or snapshot["status"] != "quoted" or snapshot["guard"]["decision"] != "approved":
            return None
        docs, rows = request["documents"], result["rows"]
        if not isinstance(docs, list) or not isinstance(rows, list) or not 1 <= len(docs) == len(rows) <= 16:
            return None
        if len({d["id"] for d in docs}) != len(docs):
            return None
        for doc, answer in zip(docs, rows):
            if not ORDER.fullmatch(doc["id"]) or doc["id"] != answer["id"] or not isinstance(doc["text"], str):
                return None
            value, excerpt = answer["answer"], answer["evidence"]
            if value is None and excerpt is None:
                continue
            if not all(isinstance(s, str) and s.strip() for s in (value, excerpt)) or excerpt not in doc["text"]:
                return None
        term, = quote["accepts"]
        if quote["x402Version"] != 2 or term["scheme"] != "exact" or term["extra"]["orderId"] != order_id:
            return None
        if any(record["network"] != "hedera:mainnet" or record["asset"] != "0.0.0"
               for record in (request, snapshot["quote"], term, receipt)):
            return None
        amount = atomic(term["amount"])
        if not 0 < amount <= atomic(request["max_amount_atomic"]):
            return None
        if not (receipt["amount_atomic"] == snapshot["quote"]["amount_atomic"] == term["amount"]):
            return None
        if (receipt["status"] != "settled" or receipt["transaction_id"] != tx
                or receipt["recipient"] != term["payTo"] or not re.fullmatch(r"0\.0\.[1-9][0-9]*", term["payTo"])
                or term["extra"]["feePayer"] != tx_id[1]):
            return None
        return {"order_id": order_id, "transaction_id": tx, "recipient": term["payTo"], "gross_atomic": str(amount)}
    except (ValueError, KeyError, TypeError):
        return None


def archived_purchases(market):
    """Replay the buyer verifier against saved Mirror bytes and the operator's draft."""
    proofs = market.get("purchase_proofs", [])
    if not isinstance(proofs, list):
        raise ValueError("invalid purchase archive")
    internal = market.get("internal_recipients", {})
    if not isinstance(internal, dict):
        raise ValueError("invalid internal recipients")
    for ref in internal.values():
        reference(ref)
    by_tx = {}
    for proof in proofs:
        tx = proof["review"]["transactionId"]
        if not TX.fullmatch(tx) or by_tx.setdefault(tx, proof) != proof:
            raise ValueError("conflicting purchase archive")
    verified, internal_debits = {}, {}
    reviewable = []
    for proof in by_tx.values():
        if proof["review"].get("payTo") in internal and proof.get("supplier_ref") is not None:
            raise EvidenceConflict("Reconcile the ownership and supplier independence evidence for the same recipient.")
        if (not isinstance(proof.get("mirror_json"), str) or
                not market.get("buyer_account") or proof["review"].get("buyerAccount") != market["buyer_account"]):
            continue
        if proof["review"].get("payTo") not in internal:
            if not proof.get("supplier_ref") or not proof.get("input_ref"):
                continue
            reference(proof["supplier_ref"])
            reference(proof["input_ref"])
        reviewable.append(proof)
    if reviewable:
        proc = subprocess.run(["node", str(Path(__file__).with_name("verify-archived-purchases.ts").resolve())],
                              input=json.dumps(reviewable), capture_output=True, text=True, check=True, timeout=30)
        for result in decode(proc.stdout):
            if result["status"] != "confirmed":
                continue
            debit = result["evidence"]
            if debit["recipient"] in internal:
                internal_debits[debit["transaction_id"]] = debit
            else:
                item = result["cost_item"]
                verified[item["id"]] = item
    return by_tx, verified, internal_debits


def summarize_market(orders, totals, shared, market, invalid, unused):
    group = totals["independent"]
    reasons = []
    if not group["sales"]:
        reasons.append("no_independent_sales")
    if totals["unknown"]["matched_orders"] or invalid or unused:
        reasons.append("unresolved_sales_evidence")
    if group["refunds_incomplete_orders"]:
        reasons.append("missing_refund_coverage")
    covered = shared["complete"] and not group["costs_incomplete_orders"]
    if not covered:
        reasons.append("missing_cost_coverage")

    archives, verified, internal_debits = archived_purchases(market)
    incoming = {order["transaction_id"]: order for order in orders}
    for tx in internal_debits.keys() & incoming.keys():
        credit, debit = incoming[tx], internal_debits[tx]
        if (credit["classification"] != "internal" or credit["order_id"] != debit["order_id"]
                or credit["recipient"] != debit["recipient"] or credit["gross_atomic"] != debit["amount_atomic"]):
            reasons.append("conflicting_internal_transfer")
            break
    internal_refs = {debit["ref"] for debit in internal_debits.values()}
    if any(item["ref"] in internal_refs for order in orders for item in order["refunds"]["items"]):
        reasons.append("internal_transfer_in_refunds")
    independent = [order for order in orders if order["classification"] == "independent"]
    costs = [item for order in independent for item in order["costs"]["items"]]
    if any(item["id"].startswith("buyer-payment:") for order in independent for item in order["refunds"]["items"]):
        reasons.append("buyer_payment_in_refunds")
    operating_ids = market.get("operating_cost_ids", [])
    if not isinstance(operating_ids, list):
        raise ValueError("invalid operating cost IDs")
    remaining_operating = {reference(item_id) for item_id in operating_ids}
    principal, operating, seen = [], [], set()
    for item in costs + shared["items"]:
        if is_buyer_payment_item(item):
            tx = item["id"].rsplit(":", 1)[1]
            if tx in incoming or verified.get(item["id"]) != item:
                reasons.append("unverified_purchase")
            else:
                principal.append(int(item["amount_atomic"]))
                seen.add(tx)
        elif (item["id"] not in remaining_operating or item["id"].startswith("buyer-payment:") or
              item["ref"].startswith(MIRROR_DETAIL)):
            reasons.append("unclassified_cost")
        else:
            operating.append(int(item["amount_atomic"]))
            remaining_operating.remove(item["id"])
    if remaining_operating:
        reasons.append("unmatched_operating_cost_id")
    if archives.keys() - seen - internal_debits.keys():
        reasons.append("unreconciled_purchase_archive")

    purchase_unknown = any(reason in reasons for reason in (
        "unverified_purchase", "unclassified_cost", "unreconciled_purchase_archive", "buyer_payment_in_refunds"))
    operating_known = covered and not remaining_operating and "unclassified_cost" not in reasons
    gross = group["realized_gross_atomic"]
    refunds = group["refunds_atomic"] if group["sales"] and "internal_transfer_in_refunds" not in reasons else None
    profit = None if reasons else str(int(gross) - int(refunds) - sum(principal) - sum(operating))
    return {"network": "hedera:mainnet", "asset": "0.0.0", "unit": "tinybar",
            "independent_sales": group["sales"], "settled_independent_gross_atomic": gross,
            "refunds_atomic": refunds,
            "verified_input_purchases_atomic": str(sum(principal)) if covered and not purchase_unknown else None,
            "recorded_operating_costs_atomic": str(sum(operating)) if operating_known else None,
            "operating_profit_atomic": profit, "status": "known" if profit is not None else "unknown",
            "unknown_reasons": sorted(set(reasons)),
            "verified_internal_outgoing": {"count": len(internal_debits),
                                           "amount_atomic": str(sum(int(d["amount_atomic"]) for d in internal_debits.values()))},
            "other_incoming_transfers": {scope: {"count": totals[scope]["matched_orders"],
                                                  "amount_atomic": totals[scope]["gross_atomic"]}
                                         for scope in SCOPES if scope != "independent"}}


def qualify_sale(order_id, buyer, owned_accounts, sales, market, items, unused, invalid):
    report = {"order_id": order_id, "status": "unqualified", "external_gross_atomic": None}
    if invalid or len(sales) != 1:
        return dict(report, reason="no_unique_delivered_settlement")
    sale, = sales
    tx = sale["transaction_id"]
    if any(order_id == other_order or tx == other_tx for other_order, other_tx in unused):
        return dict(report, reason="conflicting_invoice_evidence")
    if sale["classification"] != "independent":
        return dict(report, reason="independent_buyer_not_attested")
    if sale["recipient"] not in owned_accounts:
        return dict(report, reason="recipient_not_in_operator_inventory")

    payer, timestamp = tx.split("@")
    mirror_id = payer + "-" + timestamp.replace(".", "-")
    mirror_ref = f"{MIRROR_DETAIL}{mirror_id}?nonce=0&scheduled=false"
    hashscan = f"https://hashscan.io/mainnet/transaction/{mirror_id}"
    archived = market.get("purchase_proofs", [])
    if not isinstance(archived, list):
        raise ValueError("invalid purchase archive")
    if (any(proof["review"]["transactionId"] == tx for proof in archived)
            or any(item["id"] == "buyer-payment:hedera:mainnet:" + tx or item["ref"] in (mirror_ref, hashscan)
                   for item in items)):
        return dict(report, reason="transaction_already_recorded_as_expense_or_refund")

    internal = market.get("internal_recipients", {})
    if not isinstance(internal, dict):
        raise ValueError("invalid operator accounts")
    accounts = list(owned_accounts) + list(internal)
    if "buyer_account" in market:
        accounts.append(market["buyer_account"])
    # The operator's own accounts are private inputs. Only the expected transfer goes to Mirror.
    expected = {"orderId": order_id, "buyerAccount": buyer, "payTo": sale["recipient"],
                "feePayer": payer, "transactionId": tx, "amountAtomic": sale["gross_atomic"], "owned": accounts}
    proc = subprocess.run(["node", str(Path(__file__).with_name("verify-sale-transfer.ts").resolve())],
                          input=json.dumps(expected), capture_output=True, text=True, check=True, timeout=12)
    result = decode(proc.stdout)
    if result["status"] != "confirmed":
        return dict(report, reason=result["reason"])
    return {"order_id": order_id, "transaction_id": tx, "status": "qualified",
            "network": "hedera:mainnet", "asset": "0.0.0", "unit": "tinybar",
            "external_gross_atomic": sale["gross_atomic"], "consensus_timestamp": result["consensus_timestamp"],
            "mirror_url": mirror_ref, "hashscan_url": hashscan}


def report(database, evidence_path, *, market_summary=False, qualification=None):
    manifest = decode(evidence_path.read_text(encoding="utf-8")) if evidence_path else {"version": 1, "sales": []}
    used_items = {}
    evidence = load_evidence(manifest, used_items)
    market = manifest.get("market", {}) if market_summary or qualification else {}
    if not isinstance(market, dict):
        raise ValueError("expected market ledger")
    shared = coverage(market.get("unallocated_costs"), used_items, ("market",))
    all_items = [item for record in evidence.values() for kind in ("costs", "refunds") for item in record[kind]["items"]]
    check_buyer_payment_aliases(all_items + shared["items"])
    sales, invalid = [], 0
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        # For a single invoice, scope reads of private documents to that order. Also
        # reject a transaction that any other stored attempt or delivery claims.
        invoice_filter = "" if qualification is None else """
            AND a.order_id = ? AND
                (SELECT COUNT(*) FROM payment_attempts other WHERE other.order_id=a.order_id) = 1 AND
                (SELECT COUNT(*) FROM paid_deliveries other WHERE other.order_id=l.order_id) = 1 AND
                (SELECT COUNT(*) FROM payment_attempts other WHERE other.transaction_id=a.transaction_id) = 1 AND
                (SELECT COUNT(*) FROM paid_deliveries other WHERE other.transaction_id=l.transaction_id) = 1
        """
        candidates = db.execute("""
            SELECT a.order_id, a.transaction_id, s.request_json, s.snapshot_json, d.result_json, p.quote, l.receipt_json
            FROM payment_attempts a
            JOIN paid_deliveries l ON l.order_id = a.order_id AND l.transaction_id = a.transaction_id
            JOIN payment_orders p ON p.order_id = a.order_id
            JOIN admissions s ON s.order_id = a.order_id
            JOIN deliveries d ON d.order_id = a.order_id
            WHERE a.status = 'settled' AND d.state = 'delivered'
        """ + invoice_filter + " ORDER BY a.order_id, a.transaction_id", (qualification[0],) if qualification else ())
        for row in candidates:
            sale = matched_receipt(row)
            if sale is None:
                invalid += 1
            else:
                sales.append(sale)
    # Reject ambiguous identities rather than attributing one transaction to two orders.
    orders = Counter(s["order_id"] for s in sales)
    transactions = Counter(s["transaction_id"] for s in sales)
    output = []
    for sale in sales:
        key = (sale["order_id"], sale["transaction_id"])
        if orders[key[0]] != 1 or transactions[key[1]] != 1:
            invalid += 1
            continue
        evidence_row = evidence.pop(key, None)
        if evidence_row is None:
            evidence_row = {"classification": "unknown", "classification_ref": None,
                            "costs": coverage(None, {}, key), "refunds": coverage(None, {}, key)}
        sale.update(evidence_row)
        costs, refunds = sale["costs"], sale["refunds"]
        independent = sale["classification"] == "independent"
        sale["realized_gross_atomic"] = sale["gross_atomic"] if independent else None
        sale["net_revenue_atomic"] = None
        sale["net_profit_atomic"] = None
        if independent and refunds["complete"]:
            net = int(sale["gross_atomic"]) - int(refunds["recorded_atomic"])
            sale["net_revenue_atomic"] = str(net)
            if costs["complete"]:
                sale["net_profit_atomic"] = str(net - int(costs["recorded_atomic"]))
        output.append(sale)
    if qualification:
        return qualify_sale(*qualification, output, market, all_items + shared["items"], evidence, invalid)
    totals = {}
    for scope in SCOPES:
        group = [s for s in output if s["classification"] == scope]
        totals[scope] = {"matched_orders": len(group), "sales": len(group) if scope == "independent" else 0}
        for kind in ("costs", "refunds"):
            incomplete = sum(not sale[kind]["complete"] for sale in group)
            totals[scope][kind + "_incomplete_orders"] = incomplete
            totals[scope][kind + "_atomic"] = None if incomplete else str(sum(
                int(sale[kind]["recorded_atomic"]) for sale in group))
        totals[scope]["gross_atomic"] = str(sum(int(s["gross_atomic"]) for s in group))
        for field in ("realized_gross_atomic", "net_revenue_atomic", "net_profit_atomic"):
            values = [s[field] for s in group]
            totals[scope][field] = str(sum(map(int, values))) if values and None not in values else None
    if market_summary:
        return summarize_market(output, totals, shared, market, invalid, len(evidence))
    return {"network": "hedera:mainnet", "asset": "0.0.0", "unit": "tinybar",
            "evidence_file": str(evidence_path) if evidence_path else None, "orders": output,
            "totals_by_classification": totals, "invalid_joined_rows": invalid, "unused_evidence_records": len(evidence)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--evidence", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--market-summary", action="store_true", help="summarize the local market operating ledger")
    mode.add_argument("--qualify-sale", metavar="ORDER_ID", help="check one delivered invoice against mainnet")
    parser.add_argument("--buyer", help="independently identified external debit account for this invoice")
    parser.add_argument("--owned-account", action="append", default=[], help="operator-owned HBAR account (repeatable)")
    args = parser.parse_args()
    qualification = None
    if args.qualify_sale is not None:
        if not (ORDER.fullmatch(args.qualify_sale) and args.buyer and args.owned_account and args.evidence):
            parser.error("--qualify-sale requires an order ID, --evidence, --buyer and --owned-account")
        qualification = (args.qualify_sale, args.buyer, args.owned_account)
    elif args.buyer or args.owned_account:
        parser.error("--buyer and --owned-account apply to --qualify-sale")
    try:
        result = report(args.database, args.evidence, market_summary=args.market_summary, qualification=qualification)
        print(json.dumps(result, indent=2))
        if qualification and result["status"] != "qualified":
            sys.exit(3)
    except EvidenceConflict as exc:
        sys.exit(str(exc))
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        sys.exit("Could not validate the local evidence file or read the existing revenue database.")
