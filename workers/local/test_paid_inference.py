from concurrent.futures import ThreadPoolExecutor
import json
import os
import tempfile
import threading
import unittest
from unittest import mock

import paid_inference as p

RECEIPT = {"network": "hedera:mainnet", "asset": "0.0.0", "order_id": "o1", "status": "settled", "recipient": "0.0.42",
           "transaction_id": "0.0.1234@1700000000.000000001", "amount_atomic": "500000000"}
OK = json.dumps({"type": "message", "model": p.VENDORS["anthropic-pinned"].model, "stop_reason": "end_turn",
                 "content": [{"type": "text", "text": "hi"}],
                 "usage": {"input_tokens": 3, "output_tokens": 1}}).encode()


class PaidTest(unittest.TestCase):
    def setUp(self):
        self.db = p.open_ledger(":memory:")
        self.calls = []
        os.environ["NOGRA_ANTHROPIC_KEY"] = "k"
        os.environ["NOGRA_OPENROUTER_KEY"] = "k"

    def go(self, receipt=RECEIPT, reply=(200, "application/json", OK), vendor="anthropic-pinned", order="o1"):
        def send(*args):
            self.calls.append(args)
            if isinstance(reply, Exception):
                raise reply
            return reply
        return p.run_paid(order, "hello", receipt, vendor_key=vendor, quote_tinybar=500000000,
                          min_tinybar=400000000, recipient="0.0.42", price_valid_until=1_700_000_050, ledger=self.db, transport=send, clock=lambda: 1_700_000_000)

    def status(self):
        return self.db.execute("SELECT status FROM spend").fetchone()[0]

    def test_completed(self):
        out = self.go()
        self.assertEqual(out["usage"]["total_tokens"], 4)
        self.assertEqual(self.status(), "completed")

    def test_testnet_fails_before_call(self):
        with self.assertRaises(p.PaidError):
            self.go({**RECEIPT, "network": "testnet"})
        self.assertEqual(self.calls, [])

    def test_wrong_order_currency_or_amount(self):
        for bad in ({"order_id": "o2"}, {"currency": "USDC"}, {"amount_atomic": "1"}, {"amount_atomic": 5}):
            with self.assertRaises(p.PaidError):
                self.go({**RECEIPT, **bad})
        self.assertEqual(self.calls, [])

    def test_concurrent_orders_share_one_operator_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            path = directory + "/market.sqlite"
            p.open_ledger(path).close()
            ready = threading.Barrier(2)

            def claim(number):
                db = p.open_ledger(path)
                try:
                    ready.wait(timeout=3)
                    p.reserve(db, "order" + str(number), "transaction" + str(number),
                              "openrouter-haiku45", lambda: 1700000000, 20_000)
                    return "reserved"
                except p.PaidError as error:
                    return str(error)
                finally:
                    db.close()

            with ThreadPoolExecutor(2) as pool:
                self.assertCountEqual(pool.map(claim, (1, 2)), ["reserved", "supplier budget exhausted"])

    def test_timeout_uncertain_no_retry(self):
        with self.assertRaises(p.PaidError):
            self.go(reply=TimeoutError())
        self.assertEqual((len(self.calls), self.status()), (1, "uncertain"))
        with self.assertRaises(p.PaidError):
            self.go()
        self.assertEqual(len(self.calls), 1)

    def test_unknown_cost_is_failed_delivery(self):
        raw = json.dumps({"model": p.VENDORS["openrouter-pinned"].model, "usage": {"prompt_tokens": 2,
                          "completion_tokens": 1}, "choices": [{"finish_reason": "stop",
                          "message": {"role": "assistant", "content": "x"}}]}).encode()
        with self.assertRaises(p.PaidError):
            self.go(reply=(200, "application/json", raw), vendor="openrouter-pinned")
        self.assertEqual(self.status(), "failed_delivery")

    def test_redirect_and_unlisted_vendor(self):
        with self.assertRaises(p.PaidError):
            self.go(reply=(302, "text/html", b""))
        with self.assertRaises(p.PaidError):
            self.go(vendor="caller-url", order="o9")


if __name__ == "__main__":
    with mock.patch.dict(os.environ, {}):
        unittest.main()
