"""Offline acceptance for the native public seller directory consumer."""
from email.message import Message
from io import BytesIO
import json
import unittest
from unittest.mock import Mock

from market_sellers import CATALOG, MAX_BYTES, NoCatalogRedirect, parse_directory, read_public_directory


def listing(index=1):
    return {
        "submission_id": f"{index:064x}",
        "seller_id": f"ed25519:{index:064x}",
        "service_id": "remote-inference",
        "revision": 2,
        "name": "استنتاج بیرونی",
        "description": "A signed public listing for model inference.",
        "capability": "inference",
        "protocol": "http:json",
        "input_media_type": "application/json",
        "output_media_type": "text/plain",
        "billing": {
            "network": "hedera:mainnet", "asset": "0.0.0", "unit": "tinybar", "price_atomic": "4500",
            "recipient_verified": False,
        },
        "review_status": "pending_review",
        "funding_status": "payments_disabled",
        "delivery_status": "unverified",
        "purchase_enabled": False,
        "public_invoke_enabled": False,
    }


def document(*rows, cursor=None):
    return {"version": 1, "listings": list(rows), "next_after": cursor}


class Response(BytesIO):
    def __init__(self, value, *, url=CATALOG, mime="application/json; charset=utf-8", status=200):
        super().__init__(value)
        self.url = url
        self.status = status
        self.headers = Message()
        self.headers["content-type"] = mime

    def geturl(self):
        return self.url


class SellerDirectoryTests(unittest.TestCase):
    def test_reads_fixed_catalog_without_application_credentials(self):
        opener = Mock()
        opener.open.return_value = Response(json.dumps(document(listing())).encode())
        page = read_public_directory(opener=opener)
        self.assertEqual(len(page.listings), 1)
        self.assertEqual(page.listings[0].name, "استنتاج بیرونی")
        self.assertEqual(page.listings[0].price_tinybar, "4500")
        self.assertIsNone(page.next_after)
        request, = opener.open.call_args.args
        self.assertEqual(request.full_url, CATALOG)
        self.assertEqual(request.method, "GET")
        self.assertIsNone(request.data)
        self.assertEqual(dict(request.header_items()), {"Accept": "application/json"})

    def test_rejects_checkout_flags_and_malformed_wire_fields(self):
        for delta in (
            {"purchase_enabled": True}, {"review_status": "approved"}, {"public_invoke_enabled": 0},
            {"capability": []}, {"protocol": "binary"}, {"service_id": "invalid-id/../"},
            {"revision": True}, {"revision": 1_000_001}, {"name": "space "},
            {"description": "description\ninjected"}, {"input_media_type": "text/html"},
            {"endpoint": "https://external.example"}, {"seller_id": "owner"},
            {"billing": dict(listing()["billing"], price_atomic="0")},
            {"billing": dict(listing()["billing"], network=[])},
            {"billing": dict(listing()["billing"], recipient_verified=True)},
        ):
            with self.subTest(delta=delta), self.assertRaises(ValueError):
                parse_directory(document({**listing(), **delta}))

    def test_cursor_tracks_sorted_full_page_and_does_not_repeat(self):
        full = [listing(index) for index in range(1, 51)]
        cursor = full[-1]["submission_id"]
        self.assertEqual(parse_directory(document(*full, cursor=cursor)).next_after, cursor)
        for invalid in (
            document(*reversed(full), cursor=cursor), document(*full[:-1], cursor=cursor),
            document(*full, cursor=full[0]["submission_id"]), document(listing(), listing()),
        ):
            with self.assertRaises(ValueError):
                parse_directory(invalid)
        opener = Mock()
        url = f"{CATALOG}?after={cursor}"
        opener.open.return_value = Response(json.dumps(document(listing(51))).encode(), url=url)
        self.assertEqual(read_public_directory(cursor, opener=opener).listings[0].submission_id, f"{51:064x}")
        self.assertEqual(opener.open.call_args.args[0].full_url, url)
        opener.open.return_value = Response(json.dumps(document(listing(50))).encode(), url=url)
        with self.assertRaisesRegex(ValueError, "cursor"):
            read_public_directory(cursor, opener=opener)
        opener.reset_mock()
        with self.assertRaisesRegex(ValueError, "cursor"):
            read_public_directory("https://external.example", opener=opener)
        opener.open.assert_not_called()

    def test_rejects_redirects_extra_content_and_duplicate_keys(self):
        opener = Mock()
        valid = json.dumps(document()).encode()
        cases = (
            Response(valid, url="https://elsewhere.example/api/sellers/v1/catalog"),
            Response(valid, mime="text/html"),
            Response(valid, status=301),
            Response(b" " * (MAX_BYTES + 1)),
            Response(b'{"version":1,"version":1,"listings":[],"next_after":null}'),
        )
        for response in cases:
            opener.open.return_value = response
            with self.assertRaises(ValueError):
                read_public_directory(opener=opener)
        self.assertIsNone(NoCatalogRedirect().redirect_request(None, None, 301, None, None, "https://elsewhere.example"))


if __name__ == "__main__":
    unittest.main()
