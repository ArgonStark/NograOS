"""Contract tests for the GNOME read-only hosted inference view."""
import json
import unittest
from unittest.mock import Mock, patch

from market_hosted import BASE, OFFER_URL, parse_offers, read_hosted_offers
from test_market_sellers import Response

NOW = 1_800_000_000


def model(**changes):
    return {"model": "lab/model-1", "recipient": "0.0.123", "fee_payer": None, "amount_atomic": "14167550",
            "available": True, "price_valid_until_unix_s": NOW + 60, "max_prompt_bytes": 2048,
            "max_output_tokens": 128, **changes}


def offer(*rows, **changes):
    return {"version": 1, "service_id": "text-inference", "network": "hedera:mainnet", "seller": "NograOS",
            "asset": "0.0.0", "prompt_processing": "external", "payment_channel": "hedera_native_transfer",
            "quote_url": BASE + "/direct/quotes", "models": list(rows), **changes}


class HostedTests(unittest.TestCase):
    def test_request_is_public_fixed_read_only(self):
        opener = Mock()
        opener.open.return_value = Response(json.dumps(offer(model())).encode(), url=OFFER_URL)
        with patch("market_hosted.time.time", return_value=NOW):
            row, = read_hosted_offers(opener=opener)
        request, = opener.open.call_args.args
        self.assertEqual((request.full_url, request.method, request.data), (OFFER_URL, "GET", None))
        self.assertEqual(dict(request.header_items()), {"Accept": "application/json"})
        self.assertEqual((row.model, row.hbar, row.recipient, row.fee_payer),
                         ("lab/model-1", "0.14167550", "0.0.123", None))

    def test_unavailable_or_outside_price_window(self):
        for changes in ({"available": False}, {"price_valid_until_unix_s": NOW},
                        {"price_valid_until_unix_s": NOW + 901}):
            self.assertEqual(parse_offers(offer(model(**changes)), NOW), ())
        self.assertEqual(parse_offers(offer(), NOW), ())

    def test_zero_expiry_without_price(self):
        inactive = model(available=False, price_valid_until_unix_s=0)
        active = model(model="lab/model-2")
        for rows in ((inactive, active), (active, inactive)):
            with self.subTest(order=[row["model"] for row in rows]):
                parsed, = parse_offers(offer(*rows), NOW)
                self.assertEqual(parsed.model, active["model"])
        self.assertEqual(parse_offers(offer(inactive, dict(active, available=False, price_valid_until_unix_s=0)), NOW), ())

    def test_zero_expiry_does_not_hide_malformed_terms(self):
        for changes in ({"available": True, "price_valid_until_unix_s": 0},
                        {"available": False, "price_valid_until_unix_s": -1},
                        {"available": False, "price_valid_until_unix_s": False},
                        {"available": False, "price_valid_until_unix_s": 0, "recipient": "wrong"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                parse_offers(offer(model(), model(model="lab/model-2", **changes)), NOW)

    def test_envelope_and_payment_terms(self):
        for change in ({"version": True}, {"network": "hedera:testnet"}, {"seller": "unverified"},
                       {"asset": "0.0.123"}, {"service_id": "chat"}, {"prompt_processing": "local"},
                       {"payment_channel": []}, {"quote_url": "https://example.org/api/mainnet/inference/direct/quotes"}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                parse_offers(offer(model(), **change), NOW)
        for change in ({"available": 1}, {"recipient": "0.0.0"}, {"recipient": "0.0.0123"},
                       {"fee_payer": "0.0.321"}, {"payment_channel": "x402"}, {"amount_atomic": "1.5"},
                       {"amount_atomic": "9223372036854775808"}, {"amount_atomic": "0"}, {"model": "../evil/id"},
                       {"price_valid_until_unix_s": True}, {"max_prompt_bytes": 8193}, {"max_output_tokens": 257}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                parse_offers(offer(model(**change)), NOW)
        with self.assertRaises(ValueError):
            parse_offers(offer(model(), model()), NOW)
        x402 = {"payment_channel": "x402", "quote_url": BASE + "/quotes"}
        row, = parse_offers(offer(model(fee_payer="0.0.321", amount_atomic="9223372036854775807"), **x402), NOW)
        self.assertEqual((row.fee_payer, row.hbar), ("0.0.321", "92233720368.54775807"))
        with self.assertRaises(ValueError):
            parse_offers(offer(model(fee_payer="0.0.123"), **x402), NOW)


if __name__ == "__main__":
    unittest.main()
