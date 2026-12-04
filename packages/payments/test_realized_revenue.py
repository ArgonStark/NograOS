import base64
import copy
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


CLI = Path(__file__).with_name("realized-revenue.py")
PRICE = "9007199254740993"
TERMS = {"network": "hedera:mainnet", "asset": "0.0.0"}
PRIVATE = "private question or worker output"


class RevenueCLI(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.database = Path(work.name) / "orders #1?.sqlite"
        self.manifest = Path(work.name) / "evidence.json"
        self.db = sqlite3.connect(self.database)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT);
            CREATE TABLE deliveries(order_id TEXT PRIMARY KEY, state TEXT, result_json TEXT);
            CREATE TABLE paid_deliveries(order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE, receipt_json TEXT);
            CREATE TABLE payment_attempts(order_id TEXT PRIMARY KEY, fingerprint TEXT, transaction_id TEXT UNIQUE, status TEXT);
            CREATE TABLE payment_orders(order_id TEXT PRIMARY KEY, quote TEXT);
        """)
        self.sequence = 0

    def sale(self, name, state="delivered", status="settled", *, tx=None, price=PRICE, pay_to="0.0.92", **override):
        self.sequence += 1
        tx = tx or f"0.0.93@100.{self.sequence:09}"
        key = {"order_id": name, "transaction_id": tx}
        request = dict(TERMS, version=1, order_id=name, max_amount_atomic=price,
                       question=PRIVATE, documents=[{"id": "item", "text": PRIVATE}])
        snapshot = dict(order_id=name, status="quoted", guard={"decision": "approved"},
                        quote=dict(TERMS, amount_atomic=price, estimated_cost_atomic="999"))
        receipt = dict(TERMS, **key, status="settled", recipient=pay_to, amount_atomic=price)
        receipt.update(override)
        term = dict(TERMS, scheme="exact", payTo=pay_to, amount=price, extra={"orderId": name, "feePayer": tx.split("@")[0]})
        result = dict(order_id=name, rows=[dict(id="item", answer=PRIVATE, evidence=PRIVATE)])
        self.db.execute("INSERT INTO admissions VALUES (?,?,?)", (name, json.dumps(request), json.dumps(snapshot)))
        self.db.execute("INSERT INTO deliveries VALUES (?,?,?)", (name, state, json.dumps(result)))
        self.db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)", (name, tx, json.dumps(receipt)))
        self.db.execute("INSERT INTO payment_attempts VALUES (?,?,?,?)", (name, PRIVATE, tx, status))
        self.db.execute("INSERT INTO payment_orders VALUES (?,?)", (name, json.dumps(dict(x402Version=2, accepts=[term]))))
        return key

    def run_report(self, records=None, success=True, *, market_summary=False, market=None):
        self.db.commit()
        args = [sys.executable, "-B", str(CLI), str(self.database)]
        if market_summary:
            args.append("--market-summary")
        if records is not None:
            manifest = {"version": 1, "sales": records}
            if market is not None:
                manifest["market"] = market
            self.manifest.write_text(json.dumps(manifest))
            args.extend(["--evidence", str(self.manifest)])
        before = hashlib.sha256(self.database.read_bytes()).digest()
        proc = subprocess.run(args, capture_output=True, text=True)
        self.assertEqual(hashlib.sha256(self.database.read_bytes()).digest(), before)
        self.assertNotIn(PRIVATE, proc.stdout + proc.stderr)
        if not success:
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(proc.stdout, "")
            return proc.stderr
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_external_only_exact_totals_partial_evidence_and_replay(self):
        first, second = self.sale("independent-a"), self.sale("independent-b")
        item = {"id": "allocation-1", "amount_atomic": str(int(PRICE) + 10), "ref": "worker/invoice-1"}
        costs = {"complete": True, "coverage_ref": "ledger/cost-a", "items": [item, item]}
        zero = {"complete": True, "coverage_ref": "ledger/refunds-a",
                "items": [{"id": "refund-a", "amount_atomic": "0", "ref": "refund-log/a"}]}
        a = dict(first, classification="independent", classification_ref="buyer/a", costs=costs, refunds=zero)
        b = dict(second, classification="independent", classification_ref="buyer/b",
                 refunds={"complete": True, "coverage_ref": "ledger/refunds-b", "items": []})
        fixture = dict(self.sale("fixture"), classification="fixture", classification_ref="test-run/1")
        internal = dict(self.sale("internal"), classification="internal", classification_ref="operator/1")
        self.sale("unknown")
        records = [a, a, b, fixture, internal]
        report = self.run_report(records)
        group = report["totals_by_classification"]["independent"]
        self.assertEqual(group["gross_atomic"], str(int(PRICE) * 2))
        self.assertEqual(group["sales"], 2)
        self.assertIsNone(group["net_profit_atomic"])
        self.assertEqual(group["costs_incomplete_orders"], 1)
        self.assertEqual(group["refunds_atomic"], "0")
        rows = {r["order_id"]: r for r in report["orders"]}
        self.assertEqual(rows["independent-a"]["net_profit_atomic"], "-10")
        self.assertEqual(rows["independent-a"]["costs"]["items"], [item])
        self.assertEqual(rows["independent-a"]["refunds"]["recorded_atomic"], "0")
        self.assertIsNone(rows["independent-b"]["costs"]["recorded_atomic"])
        self.assertEqual(rows["unknown"]["classification"], "unknown")
        for scope in ("unknown", "fixture", "internal"):
            self.assertEqual(report["totals_by_classification"][scope]["gross_atomic"], PRICE)
        b["costs"] = {"complete": True, "coverage_ref": "ledger/allocated-b", "items": []}
        b["refunds"]["items"] = [{"id": "refund-b", "amount_atomic": PRICE, "ref": "refund-log/b"}]
        complete = self.run_report(records)
        self.assertEqual(complete["totals_by_classification"]["independent"]["net_profit_atomic"], "-10")
        self.assertEqual(complete, self.run_report(records))

    def verified_purchase_fixture(self):
        debit = "9007199254740995"
        tx = "0.0.94@101.000000123"
        mirror_id = "0.0.94-101-000000123"
        review = dict(TERMS, orderId="vendor-order", memo="vendor-order", buyerAccount="0.0.92",
                      payTo="0.0.95", feePayer="0.0.94", transactionId=tx,
                      maxTinybar=str(int(debit) + 10), amountAtomic=debit)
        record = dict(transaction_id=mirror_id, consensus_timestamp="102.000000001",
                      result="SUCCESS", name="CRYPTOTRANSFER", nonce=0, scheduled=False,
                      memo_base64="dmVuZG9yLW9yZGVy", charged_tx_fee=7, token_transfers=[], nft_transfers=[],
                      staking_reward_transfers=[], assessed_custom_fees=[], transfers=[
                          dict(account=account, amount=amount, is_approval=False) for account, amount in
                          [(review["buyerAccount"], -int(debit)), (review["payTo"], int(debit)),
                           (review["feePayer"], -7), ("0.0.3", 7)]])
        # Feed the exact Mirror JSON text to the fixture reader to preserve int64 tokens.
        invoke = """
            import { readFileSync } from 'node:fs';
            import { verifyBuyerExpense } from './buyer-expense.ts';
            const {review, body} = JSON.parse(readFileSync(0, 'utf8'));
            const verify = intent => verifyBuyerExpense(intent, review.transactionId, async () => new Response(body));
            console.log(JSON.stringify([await verify(review), await verify(review),
                                        await verify({...review, buyerAccount: '0.0.96'})]));
        """
        proc = subprocess.run(["node", "--input-type=module", "-e", invoke], cwd=CLI.parent,
                              input=json.dumps({"review": review, "body": json.dumps({"transactions": [record]})}),
                              capture_output=True, text=True, check=True)
        first, replay, mismatch = json.loads(proc.stdout)
        self.assertEqual(first["status"], "confirmed")
        self.assertEqual(mismatch, {"status": "unverified", "evidence": None})
        item = first["cost_item"]
        self.assertEqual(item, {"id": f"buyer-payment:hedera:mainnet:{tx}", "amount_atomic": debit,
                                "ref": f"https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/{mirror_id}"
                                       "?nonce=0&scheduled=false"})
        return review, record, item, replay["cost_item"]

    def test_qualify_sale_requires_external_principal_delivered_invoice_and_no_cost_overlap(self):
        review, wire, item, _ = self.verified_purchase_fixture()
        key = self.sale(review["orderId"], tx=review["transactionId"], price=review["amountAtomic"], pay_to=review["payTo"])
        self.db.commit()
        sale = dict(key, classification="independent", classification_ref="private/client-contract")
        patch = self.manifest.with_suffix(".mjs")
        patch.write_text(r"""
            import {appendFileSync, readFileSync} from "node:fs";
            globalThis.fetch = async request => {
              appendFileSync(process.env.READ_LOG, JSON.stringify([request.method, request.url]) + "\n");
              return new Response(readFileSync(process.env.MIRROR_FIXTURE));
            };
        """)
        archive = self.manifest.with_suffix(".mirror")
        log = self.manifest.with_suffix(".log")
        del wire["assessed_custom_fees"]  # Mainnet detail omits an empty fee aggregation.
        archive.write_text(json.dumps({"transactions": [wire]}))
        env = dict(os.environ, NODE_OPTIONS=f"--import={patch.as_uri()}", MIRROR_FIXTURE=str(archive), READ_LOG=str(log))
        before = self.database.read_bytes()

        def run(rows=(sale,), market=None, buyer=None, owned=None, status=3):
            self.manifest.write_text(json.dumps({"version": 1, "sales": rows, "market": market or {}}))
            proc = subprocess.run([sys.executable, "-B", str(CLI), str(self.database), "--evidence", str(self.manifest),
                                   "--qualify-sale", key["order_id"], "--buyer", buyer or review["buyerAccount"],
                                   "--owned-account", owned or review["payTo"]], env=env, text=True, capture_output=True)
            self.assertEqual(proc.returncode, status, proc.stderr)
            self.assertNotIn(PRIVATE, proc.stdout + proc.stderr)
            self.assertNotIn("private/client-contract", proc.stdout + proc.stderr)
            self.assertEqual(self.database.read_bytes(), before)
            report = json.loads(proc.stdout)
            self.assertEqual(report["status"], "qualified" if status == 0 else "unqualified")
            if status:
                self.assertIsNone(report["external_gross_atomic"])
                self.assertNotIn("hashscan_url", report)
            return report

        for scope in ("unknown", "internal", "fixture", "test"):
            self.assertEqual(run([dict(sale, classification=scope)])["reason"], "independent_buyer_not_attested")
        self.assertEqual(run([dict(sale, classification_ref=None)])["reason"], "independent_buyer_not_attested")
        self.assertEqual(run([sale, dict(sale, order_id="another-invoice")])["reason"], "conflicting_invoice_evidence")
        self.assertEqual(run(market={"buyer_account": review["buyerAccount"]})["reason"], "account_roles_conflict")
        self.assertEqual(run(buyer=review["feePayer"])["reason"], "account_roles_conflict")
        self.assertEqual(run(owned="0.0.999")["reason"], "recipient_not_in_operator_inventory")
        internal = {review["buyerAccount"]: "private/ownership"}
        self.assertEqual(run(market={"internal_recipients": internal})["reason"], "account_roles_conflict")
        alias = dict(item, id="invoice-fee", ref=item["ref"].replace("nonce=0&scheduled=false","scheduled=false&nonce=0"))
        self.assertEqual(run(market={"unallocated_costs": {"complete": False, "items": [alias]}})["reason"],
                         "transaction_already_recorded_as_expense_or_refund")
        self.assertEqual(run(market={"purchase_proofs": [{"review": review}]})["reason"],
                         "transaction_already_recorded_as_expense_or_refund")
        self.assertFalse(log.exists())
        result = run([sale, sale], status=0)
        self.assertEqual(result["external_gross_atomic"], review["amountAtomic"])
        self.assertEqual(result["consensus_timestamp"], wire["consensus_timestamp"])
        self.assertEqual(result["hashscan_url"], "https://hashscan.io/mainnet/transaction/" + wire["transaction_id"])
        self.assertEqual(result["mirror_url"], item["ref"])
        self.assertEqual(result, run(status=0))
        self.assertEqual(run(buyer="0.0.966")["reason"], "mainnet_transfer_unverified")
        archive.write_text(json.dumps({"transactions": [dict(wire, memo_base64="d3Jvbmc=")]}))
        self.assertEqual(run()["reason"], "mainnet_transfer_unverified")
        self.assertEqual([json.loads(line) for line in log.read_text().splitlines()], [["GET", item["ref"]]] * 4)
        self.db.execute("UPDATE deliveries SET state='queued'")
        self.db.commit()
        before = self.database.read_bytes()
        self.assertEqual(run()["reason"], "no_unique_delivered_settlement")
        self.assertEqual(len(log.read_text().splitlines()), 4)

    def test_verified_buyer_debit_flows_once_to_operator_selected_sale(self):
        sale = self.sale("operator-selected-sale")
        other = self.sale("another-sale")
        review, _, item, replay = self.verified_purchase_fixture()
        manifest_row = dict(sale, costs={"complete": False, "items": [item, replay]})
        report = self.run_report([manifest_row])
        rows = {r["order_id"]: r for r in report["orders"]}
        selected = rows[sale["order_id"]]
        self.assertEqual(selected["costs"], {"complete": False, "coverage_ref": None,
                                             "items": [item], "recorded_atomic": review["amountAtomic"]})
        self.assertEqual(selected["classification"], "unknown")
        self.assertIsNone(selected["net_profit_atomic"])
        self.assertEqual(rows[other["order_id"]]["costs"]["items"], [])
        self.run_report([manifest_row, dict(other, costs={"complete": False, "items": [item]})], success=False)

    def test_market_accounts_for_each_external_debit_once_and_separates_internal_transfers(self):
        review, record, item, replay = self.verified_purchase_fixture()
        debit = review["amountAtomic"]

        def covered(*items):
            return {"complete": True, "coverage_ref": "ledger/review", "items": list(items)}

        power = {"id": "power", "amount_atomic": "11", "ref": "meter/entry-1"}
        common = {"id": "hosting", "amount_atomic": "5", "ref": "invoice/entry-2"}
        refund = {"id": "refund", "amount_atomic": "3", "ref": "refund/entry-3"}
        external = dict(self.sale("sale"), classification="independent", classification_ref="buyer/review",
                        costs=covered(item, replay, power), refunds=covered(refund))
        internal = dict(self.sale("internal"), classification="internal", classification_ref="operator/review")
        proof = {"review": review, "mirror_json": json.dumps({"transactions": [record]}),
                 "input_ref": "received/input", "supplier_ref": "supplier/review"}
        market = {"buyer_account": review["buyerAccount"], "purchase_proofs": [proof, proof],
                  "operating_cost_ids": ["power", "hosting"],
                  "unallocated_costs": covered(common, common)}
        records = [external, internal, external]

        def summary(ledger):
            return self.run_report(records, market_summary=True, market=ledger)

        result = summary(market)
        self.assertEqual(result["status"], "known")
        self.assertEqual(result["settled_independent_gross_atomic"], PRICE)
        self.assertEqual(result["other_incoming_transfers"]["internal"], {"count": 1, "amount_atomic": PRICE})
        self.assertEqual(result["verified_input_purchases_atomic"], debit)
        self.assertEqual(result["recorded_operating_costs_atomic"], "16")
        self.assertEqual(result["refunds_atomic"], "3")
        self.assertEqual(result["operating_profit_atomic"], "-21")  # the separate facilitator's fee is 7
        self.assertEqual(result, summary(market))
        unknown_cost = summary(dict(market, operating_cost_ids=["power"]))
        self.assertIn("unclassified_cost", unknown_cost["unknown_reasons"])
        self.assertIsNone(unknown_cost["operating_profit_atomic"])
        for ledger in [dict(market, purchase_proofs=[]), dict(market, buyer_account="0.0.97"),
                       dict(market, purchase_proofs=[dict(proof, input_ref=None)]),
                       dict(market, purchase_proofs=[dict(proof, mirror_json="{}")])]:
            partial = summary(ledger)
            self.assertEqual(partial["status"], "unknown")
            self.assertIsNone(partial["verified_input_purchases_atomic"])
            self.assertIsNone(partial["operating_profit_atomic"])
        self.run_report(records, success=False, market_summary=True,
                        market=dict(market, unallocated_costs=covered(dict(item, id="fee-alias"))))
        internal_market = dict(market, purchase_proofs=[{"review": review, "mirror_json": proof["mirror_json"]}],
                               internal_recipients={review["payTo"]: "ownership/treasury"})
        self.assertIsNone(summary(internal_market)["operating_profit_atomic"])  # internal debit allocated as a cost
        external["costs"] = covered(power)
        moved = summary(internal_market)
        self.assertEqual(moved["verified_internal_outgoing"], {"count": 1, "amount_atomic": debit})
        self.assertEqual(moved["verified_input_purchases_atomic"], "0")
        self.assertEqual(moved["operating_profit_atomic"], str(int(PRICE) - 19))

    def internal_market_fixture(self):
        review, record, item, _ = self.verified_purchase_fixture()
        covered = {"complete": True, "coverage_ref": "ledger/covered", "items": []}
        sale = dict(self.sale("independent-sale"), classification="independent", classification_ref="buyer/review",
                    refunds=covered.copy(), costs=covered)
        proof = {"review": review, "mirror_json": json.dumps({"transactions": [record]})}
        market = {"buyer_account": review["buyerAccount"], "purchase_proofs": [proof], "unallocated_costs": covered,
                  "internal_recipients": {review["payTo"]: "ownership/treasury"}}
        return sale, market, record, item

    def test_internal_transfer_mirror_ref_cannot_be_a_manual_refund(self):
        sale, market, _, item = self.internal_market_fixture()
        sale["refunds"]["items"] = [dict(item, id="refund-01")]
        summary = self.run_report([sale], market_summary=True, market=market)
        self.assertEqual(summary["verified_internal_outgoing"], {"count": 1, "amount_atomic": item["amount_atomic"]})
        self.assertEqual(summary["status"], "unknown")
        self.assertIn("internal_transfer_in_refunds", summary["unknown_reasons"])
        self.assertIsNone(summary["operating_profit_atomic"])
        self.assertIsNone(summary["refunds_atomic"])
        sale["refunds"]["items"][0]["ref"] = item["ref"].replace("-000000123?", "-000000124?")
        separate = self.run_report([sale], market_summary=True, market=market)
        self.assertEqual(separate["operating_profit_atomic"], "-2")

    def test_same_internal_transaction_requires_matching_order_recipient_and_principal(self):
        sale, market, record, _ = self.internal_market_fixture()
        review = market["purchase_proofs"][0]["review"]
        debit = review["amountAtomic"]
        incoming = self.sale(review["orderId"], tx=review["transactionId"], price=debit, pay_to=review["payTo"])
        records = [sale, dict(incoming, classification="internal", classification_ref="ownership/treasury")]
        matched = self.run_report(records, market_summary=True, market=market)
        self.assertEqual(matched["operating_profit_atomic"], PRICE)
        for field in ("orderId", "payTo", "amountAtomic"):
            with self.subTest(field=field):
                ledger, wire = copy.deepcopy((market, record))
                archive = ledger["purchase_proofs"][0]
                draft = archive["review"]
                if field == "orderId":
                    draft["orderId"] = draft["memo"] = "different-order"
                    wire["memo_base64"] = base64.b64encode(draft["memo"].encode()).decode()
                elif field == "payTo":
                    draft["payTo"] = wire["transfers"][1]["account"] = "0.0.97"
                    ledger["internal_recipients"][draft["payTo"]] = "ownership/second-account"
                else:
                    amount = int(debit) + 1
                    draft["amountAtomic"] = str(amount)
                    wire["transfers"][0]["amount"], wire["transfers"][1]["amount"] = -amount, amount
                archive["mirror_json"] = json.dumps({"transactions": [wire]})
                mismatch = self.run_report(records, market_summary=True, market=ledger)
                self.assertEqual(mismatch["verified_internal_outgoing"]["count"], 1)
                self.assertIn("conflicting_internal_transfer", mismatch["unknown_reasons"])
                self.assertIsNone(mismatch["operating_profit_atomic"])

    def test_refund_matches_mirror_transaction_and_selectors_independent_of_query_order(self):
        sale, market, _, item = self.internal_market_fixture()
        endpoint = item["ref"].split("?")[0]
        refund = dict(item, id="refund-01")
        sale["refunds"]["items"] = [refund]
        refund["ref"] = endpoint + "?scheduled=false&nonce=0"
        result = self.run_report([sale], market_summary=True, market=market)
        self.assertIn("internal_transfer_in_refunds", result["unknown_reasons"])
        self.assertIsNone(result["operating_profit_atomic"])
        for selectors in ("scheduled=false&nonce=1", "scheduled=true&nonce=0"):
            refund["ref"] = endpoint + "?" + selectors
            self.assertEqual(self.run_report([sale], market_summary=True, market=market)["operating_profit_atomic"], "-2")

    def test_ambiguous_mirror_refund_selectors_fail_closed(self):
        sale, market, _, item = self.internal_market_fixture()
        endpoint = item["ref"].split("?")[0]
        for query in ("nonce=0&scheduled=false&nonce=0", "scheduled=true&nonce=0&scheduled=false",
                      "nonce=0&nonce=1", "scheduled=false", "nonce=0&scheduled=", "nonce=0&scheduled=false&extra=1"):
            with self.subTest(query=query):
                sale["refunds"]["items"] = [dict(item, id="refund-01", ref=endpoint + "?" + query)]
                error = self.run_report([sale], market_summary=True, market=market, success=False)
                self.assertIn("Mirror transaction reference", error)

    def test_internal_recipient_with_supplier_independence_evidence_is_rejected(self):
        sale, market, _, _ = self.internal_market_fixture()
        market["purchase_proofs"][0].update(supplier_ref="supplier/independent", input_ref="input/received")
        error = self.run_report([sale], market_summary=True, market=market, success=False)
        self.assertIn("ownership and supplier independence", error)

    def test_market_requires_coverage_and_real_independent_receipts(self):
        empty = self.run_report(market_summary=True)
        self.assertEqual(empty["status"], "unknown")
        for field in ("operating_profit_atomic", "settled_independent_gross_atomic",
                      "recorded_operating_costs_atomic", "verified_input_purchases_atomic"):
            self.assertIsNone(empty[field])
        covered = {"complete": True, "coverage_ref": "ledger/closed", "items": []}
        records = [dict(self.sale("internal"), classification="internal", classification_ref="self/review")]
        self.assertIsNone(self.run_report(records, market_summary=True, market={"unallocated_costs": covered})
                          ["operating_profit_atomic"])
        records.append(dict(self.sale("sale"), classification="independent", classification_ref="buyer/review",
                            costs=covered, refunds=covered))
        self.assertIn("missing_cost_coverage", self.run_report(records, market_summary=True)["unknown_reasons"])
        full = self.run_report(records, market_summary=True, market={"unallocated_costs": covered})
        self.assertEqual(full["operating_profit_atomic"], PRICE)
        self.assertEqual(full["verified_input_purchases_atomic"], "0")

    def test_legacy_and_verified_ids_for_one_debit_conflict_in_either_order(self):
        sale, other = self.sale("sale-a"), self.sale("sale-b")
        item = {"id": "buyer-payment:hedera:mainnet:0.0.94@101.000000123", "amount_atomic": "125",
                "ref": "https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/"
                       "0.0.94-101-000000123?nonce=0&scheduled=false"}
        legacy = dict(item, id="vendor-invoice-17",
                      ref=item["ref"].replace("nonce=0&scheduled=false", "scheduled=false&nonce=0"))
        for first, second in [(legacy, item), (item, legacy)]:
            for records in [
                [dict(sale, costs={"complete": False, "items": [first, second]})],
                [dict(sale, costs={"complete": False, "items": [first]}),
                 dict(other, costs={"complete": False, "items": [second]})],
            ]:
                with self.subTest(first=first["id"], sales=len(records)):
                    error = self.run_report(records, success=False)
                    self.assertIn("Reconcile", error)

    def test_manual_allocations_can_share_mirror_and_document_refs(self):
        a, b = self.sale("manual-a"), self.sale("manual-b")
        for ref in ["https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/"
                    "0.0.94-101-000000123?nonce=0&scheduled=false", "ledger/shared-invoice",
                    "https://receipts.invalid/invoice?part=1&part=2"]:
            def allocation(name, amount):
                return {"id": name, "amount_atomic": amount, "ref": ref}

            report = self.run_report([
                dict(a, costs={"complete": False, "items": [allocation("part-a", "75"), allocation("part-b", "25")]}),
                dict(b, costs={"complete": False, "items": [allocation("part-c", "25")]}),
            ])
            self.assertEqual([row["costs"]["recorded_atomic"] for row in report["orders"]], ["100", "25"])
            self.assertEqual(report["orders"][0]["costs"]["items"][0]["ref"], ref)

    def test_complete_zero_expenses_do_not_establish_independence(self):
        zero = {"complete": True, "coverage_ref": "ledger/zero", "items": []}
        records = []
        for scope in ("unknown", "fixture", "internal", "test"):
            row = dict(self.sale(scope), costs=zero, refunds=zero)
            if scope == "unknown":
                row["classification"] = "independent"  # missing the buyer evidence reference
            else:
                row.update(classification=scope, classification_ref="review/" + scope)
            records.append(row)
        report = self.run_report(records)
        for row in report["orders"]:
            scope = row["order_id"]
            self.assertEqual(row["classification"], scope)
            self.assertEqual(report["totals_by_classification"][scope]["sales"], 0)
            self.assertEqual(report["totals_by_classification"][scope]["matched_orders"], 1)
            self.assertEqual(row["costs"]["recorded_atomic"], "0")
            for figures in (row, report["totals_by_classification"][scope]):
                self.assertEqual(figures["gross_atomic"], PRICE)
                self.assertIsNone(figures["realized_gross_atomic"])
                self.assertIsNone(figures["net_profit_atomic"])
                self.assertIsNone(figures["net_revenue_atomic"])
        self.assertIsNone(report["totals_by_classification"]["independent"]["net_profit_atomic"])

    def test_independent_profit_preserves_each_sign(self):
        for margin in (1, 0, -1):
            with self.subTest(margin=margin):
                key = self.sale("margin-" + str(margin))
                ref = "ledger/" + key["order_id"]
                record = dict(key, classification="independent", classification_ref="buyer/" + key["order_id"],
                              costs={"complete": True, "coverage_ref": ref, "items": [
                                  {"id": key["order_id"], "ref": ref, "amount_atomic": str(int(PRICE) - margin)}]},
                              refunds={"complete": True, "coverage_ref": ref, "items": []})
                report = self.run_report([record])
                row = next(r for r in report["orders"] if r["order_id"] == key["order_id"])
                for figures in (row, report["totals_by_classification"]["independent"]):
                    self.assertEqual(figures["realized_gross_atomic"], PRICE)
                    self.assertEqual(figures["net_revenue_atomic"], PRICE)
                    self.assertEqual(figures["net_profit_atomic"], str(margin))

    def test_excludes_unmatched_and_uncompleted_orders(self):
        self.sale("wrong-amount", amount_atomic="1")
        self.sale("wrong-payee", recipient="0.0.94")
        self.sale("wrong-network", network="hedera:testnet")
        self.sale("wrong-asset", asset="0.0.5")
        self.sale("wrong-order", order_id="other")
        self.sale("wrong-tx", transaction_id="0.0.93@100.999999999")
        self.sale("bad-result")
        self.db.execute("UPDATE deliveries SET result_json='null' WHERE order_id='bad-result'")
        self.sale("wrong-link")
        self.db.execute("UPDATE paid_deliveries SET transaction_id='other' WHERE order_id='wrong-link'")
        self.sale("pending", status="pending_reconciliation")
        self.sale("queued", state="queued")
        self.sale("only-quoted")
        self.db.execute("DELETE FROM payment_attempts WHERE order_id='only-quoted'")
        self.assertEqual(self.run_report()["orders"], [])

    def test_evidence_attaches_to_both_ids_and_conflicting_replays_fail(self):
        key = self.sale("actual")
        other = dict(key, transaction_id="0.0.93@101.000000002", classification="independent", classification_ref="buyer/a")
        report = self.run_report([other])
        self.assertEqual(report["unused_evidence_records"], 1)
        self.assertEqual(report["orders"][0]["classification"], "unknown")
        self.assertEqual(self.run_report([dict(key, classification="independent")])["orders"][0]["classification"], "unknown")
        self.run_report([dict(key, classification="fixture", classification_ref="fixture/1"),
                         dict(key, classification="independent", classification_ref="buyer/a")], success=False)

    def test_missing_database_does_not_create_file(self):
        missing = self.database.with_name("missing.sqlite")
        proc = subprocess.run([sys.executable, "-B", str(CLI), str(missing)], capture_output=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
