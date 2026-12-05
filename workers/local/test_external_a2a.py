import json
import unittest
from contextlib import closing
from io import BytesIO

from external_a2a import build_request, endpoint_parts, public_address, review


class Response(BytesIO):
    status = 200

    def getheader(self, name, default):
        return "application/json" if name.lower() == "content-type" else default


class Connection:
    sock = None

    def request(self, method, path, body, headers):
        self.sent = method, path, json.loads(body), headers

    def getresponse(self):
        _, _, request, _ = self.sent
        return Response(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": {"message": {
            "role": "ROLE_AGENT", "parts": [{"text": "Compare both assumptions."}],
        }}}).encode())

    def close(self):
        pass


class A2AReviewerTest(unittest.TestCase):
    def test_sends_only_review_text_under_the_pinned_endpoint(self):
        client = Connection()

        def connect(host):
            self.assertEqual(host, "reviewer.example.org")
            return client

        self.assertEqual(review("https://reviewer.example.org/a2a", *build_request("Approved payload"), connection=connect),
                         "Compare both assumptions.")
        method, path, request, headers = client.sent
        self.assertEqual((method, path, request["method"]), ("POST", "/a2a", "SendMessage"))
        self.assertEqual(request["params"]["message"]["parts"], [{"text": "Approved payload"}])
        self.assertNotIn("Authorization", headers)

    def test_rejects_private_dns_and_non_messages(self):
        for endpoint in ("http://reviewer.example.org/a2a", "https://127.0.0.1/a2a", "https://a.example.org/a2a?secret=x",
                         "https://user@a.example.org/a2a", "https://a.example.org/a/../b"):
            with self.subTest(endpoint=endpoint), self.assertRaises(ValueError):
                endpoint_parts(endpoint)

        def mixed_dns(*args, **kwargs):
            return [(None, None, None, None, ("93.184.216.34", 443)), (None, None, None, None, ("10.0.0.1", 443))]

        with self.assertRaises(ValueError):
            public_address("reviewer.example.org", mixed_dns)

        class Invalid(Connection):
            def getresponse(self):
                with closing(super().getresponse()) as good:
                    result = json.load(good)
                result["result"]["message"]["parts"] = [{"url": "https://example.net/data"}]
                return Response(json.dumps(result).encode())

        with self.assertRaisesRegex(ValueError, "bounded, completed text review"):
            review("https://reviewer.example.org/a2a", *build_request("Approved"), connection=lambda _host: Invalid())
