"""Verify the public contract URLs against an already-built Mission Control dist."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
from threading import Thread
import unittest
from urllib.error import HTTPError
from urllib.parse import urljoin, urlsplit
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "apps/mission-control/dist"
PROFILE = "/contracts/service-profile/profile.json"
SAMPLE = "/contracts/service-profile/order.json"
CONTRACT = "/contracts/order-v1.md"
EXAMPLES = {"/contracts/examples/order.json", "/contracts/examples/result.json"}


class PublicContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not (DIST / "index.html").is_file():
            raise RuntimeError("Run npm run build in apps/mission-control first")
        handler = partial(SimpleHTTPRequestHandler, directory=str(DIST))
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.addClassCleanup(server.server_close)
        thread = Thread(target=server.serve_forever)
        thread.start()
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(server.shutdown)
        cls.origin = f"http://127.0.0.1:{server.server_port}"

    def get_public_file(self, path):
        with urlopen(self.origin + path, timeout=5) as response:
            self.assertEqual(response.status, 200)
            body = response.read()
        self.assertEqual(body, (ROOT / path.lstrip("/")).read_bytes(), path)
        return body

    def test_follow_public_links_and_compare_source_bytes(self):
        profile = json.loads(self.get_public_file(PROFILE))
        self.assertIs(profile["purchase_enabled"], False)
        self.assertEqual(urljoin(PROFILE, profile["sample_order"]), SAMPLE)
        self.assertEqual(urljoin(PROFILE, profile["contract"]), CONTRACT)
        self.get_public_file(SAMPLE)
        markdown = self.get_public_file(CONTRACT).decode("utf-8")
        links = {
            urljoin(CONTRACT, ref) for ref in re.findall(r"\[[^\]]+\]\(([^)]+)\)", markdown)
            if not urlsplit(ref).scheme
        }
        self.assertEqual(links, {PROFILE} | EXAMPLES)
        for path in sorted(EXAMPLES):
            self.get_public_file(path)

    def test_only_allowlisted_contract_files_ship(self):
        files = {
            "/" + path.relative_to(DIST).as_posix()
            for path in (DIST / "contracts").rglob("*") if path.is_file()
        }
        self.assertEqual(files, {PROFILE, SAMPLE, CONTRACT} | EXAMPLES)
        for path in ("/contracts/service-profile/README.md", "/contracts/service-profile/test_profile.py",
                     "/deploy/web/Caddyfile", "/runtime/serve.py", "/api/orders/sample-001/result", "/.env"):
            with self.subTest(path=path):
                with self.assertRaises(HTTPError) as failure:
                    urlopen(self.origin + path, timeout=5)
                self.assertEqual(failure.exception.code, 404)
                failure.exception.close()


if __name__ == "__main__":
    unittest.main()
