"""Report delivered, paid HBAR sales using a local operator evidence manifest."""
import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys


SCOPES = ("independent", "fixture", "internal", "test", "unknown")
ORDER = re.compile(r"[A-Za-z0-9_-]{1,64}")
TX = re.compile(r"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.[1-9][0-9]*)@[1-9][0-9]*\.[0-9]{9}")
UINT = re.compile(r"(?:0|[1-9][0-9]{0,18})")
MAX_ATOMIC = 2**63 - 1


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
        entry = {"id": item_id, "amount_atomic": str(amount), "ref": reference(item["ref"])}
        if used_items.setdefault(item_id, owner) != owner or items.setdefault(item_id, entry) != entry:
            raise ValueError("conflicting expense item ID")
    total = sum(int(item["amount_atomic"]) for item in items.values())
    return {"complete": data["complete"], "coverage_ref": ref, "items": list(items.values()),
            "recorded_atomic": str(total) if items or data["complete"] else None}


class BuyerPaymentAlias(ValueError):
    """A verified principal overlaps an existing allocation."""


def is_buyer_payment_item(item):
    prefix = "buyer-payment:hedera:mainnet:"
    tx = item["id"].removeprefix(prefix)
    if tx == item["id"] or not TX.fullmatch(tx):
        return False
    payer, timestamp = tx.split("@")
    mirror_id = payer + "-" + timestamp.replace(".", "-")
    return item["ref"] == (f"https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/{mirror_id}"
                           "?nonce=0&scheduled=false")


def check_buyer_payment_aliases(records):
    verified_refs, allocation_refs = set(), set()
    for record in records.values():
        for item in record["costs"]["items"] + record["refunds"]["items"]:
            if is_buyer_payment_item(item):
                verified_refs.add(item["ref"])
            else:
                allocation_refs.add(item["ref"])
    if verified_refs & allocation_refs:
        raise BuyerPaymentAlias("Reconcile the existing allocation with the buyer-payment item for the same Mirror transaction.")


def load_evidence(path):
    if path is None:
        return {}
    manifest = decode(path.read_text(encoding="utf-8"))
    if type(manifest["version"]) is not int or manifest["version"] != 1 or not isinstance(manifest["sales"], list):
        raise ValueError("expected a version 1 sales manifest")
    records, used_items = {}, {}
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
    check_buyer_payment_aliases(records)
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


def report(database, evidence_path):
    evidence = load_evidence(evidence_path)
    sales, invalid = [], 0
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        candidates = db.execute("""
            SELECT a.order_id, a.transaction_id, s.request_json, s.snapshot_json, d.result_json, p.quote, l.receipt_json
            FROM payment_attempts a
            JOIN paid_deliveries l ON l.order_id = a.order_id AND l.transaction_id = a.transaction_id
            JOIN payment_orders p ON p.order_id = a.order_id
            JOIN admissions s ON s.order_id = a.order_id
            JOIN deliveries d ON d.order_id = a.order_id
            WHERE a.status = 'settled' AND d.state = 'delivered'
            ORDER BY a.order_id, a.transaction_id
        """)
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
    return {"network": "hedera:mainnet", "asset": "0.0.0", "unit": "tinybar",
            "evidence_file": str(evidence_path) if evidence_path else None, "orders": output,
            "totals_by_classification": totals, "invalid_joined_rows": invalid, "unused_evidence_records": len(evidence)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--evidence", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(report(args.database, args.evidence), indent=2))
    except BuyerPaymentAlias as exc:
        sys.exit(str(exc))
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        sys.exit("Could not validate the local evidence file or read the existing revenue database.")
