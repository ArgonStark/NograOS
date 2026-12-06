"""Verify the public contract URLs against an already-built Mission Control dist."""
from functools import partial
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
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
INFERENCE_QUOTE = "/contracts/examples/text-inference-quote.json"
INFERENCE_RESULT = "/contracts/text-inference-result-v2.schema.json"


CATALOG = "/contracts/services.json"
CSV_SAMPLE = "/contracts/examples/observations.csv"
CSV_SUMMARY_MANIFEST = "/contracts/csv-summary.service.json"


class ServiceLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "link" and attrs.get("rel") == "service-desc":
            self.links.append(attrs["href"])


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
        self.assertEqual(links, {PROFILE, INFERENCE_QUOTE, INFERENCE_RESULT} | EXAMPLES)
        for path in sorted(EXAMPLES):
            self.get_public_file(path)
        inference = json.loads(self.get_public_file(INFERENCE_QUOTE))
        self.assertEqual((inference["version"], inference["service_id"], inference["model"],
                          inference["prompt"], inference["max_output_tokens"]),
                         (2, "text-inference", "nogra-local", "Summarize this sentence", 32))
        inference_guide = markdown.split("### Text-inference quotes\n", 1)[1].split("\n## ", 1)[0]
        self.assertIn("When enabled, the same `POST /api/quotes` accepts", inference_guide)
        self.assertIn("Its payment route returns 503.", inference_guide)
        schema = json.loads(self.get_public_file(INFERENCE_RESULT))
        self.assertIn("output_sha256", schema["required"])
        self.assertIn("usage", schema["required"])

    def test_discover_services_from_built_home_page(self):
        with urlopen(self.origin + "/", timeout=5) as response:
            parser = ServiceLinks()
            parser.feed(response.read().decode("utf-8"))
        self.assertEqual([urljoin("/", path) for path in parser.links], [CATALOG])
        catalog = json.loads(self.get_public_file(CATALOG))
        extraction, conversion, inference = catalog["services"]
        self.assertEqual([service["id"] for service in catalog["services"]],
                         ["evidence-extraction", "csv-to-records", "text-inference"])
        for descriptor in catalog["services"]:
            self.assertIs(descriptor["purchase_enabled"], False)
            self.assertIs(descriptor["public_invoke_enabled"], False)
            self.get_public_file(urljoin(CATALOG, descriptor["sample_input"]))
        for key in ("input", "output"):
            target = urlsplit(urljoin(CATALOG, extraction[key]["$ref"]))
            profile = json.loads(self.get_public_file(target.path))
            self.assertIn(target.fragment.lstrip("/"), profile)
        pilot = extraction["public_quote"]
        self.assertEqual((pilot["mode"], pilot["method"], pilot["url"]),
                         ("quote-only", "POST", "https://nograos.com/api/quotes"))
        challenge = pilot["unsigned_challenge"]
        self.assertTrue(challenge["requires_available_capacity"])
        self.assertFalse(challenge["accepts_payment_signatures"])
        self.assertNotIn("public_quote", conversion)
        self.assertNotIn("public_quote", inference)
        self.assertEqual(inference["input"]["limits"]["max_prompt_bytes"], 8192)
        guide = urlsplit(urljoin(CATALOG, pilot["instructions"]))
        self.assertEqual((guide.path, guide.fragment), (CONTRACT, "public-price-quote"))
        self.assertIn(b"## Public price quote", self.get_public_file(guide.path))
        self.assertEqual(conversion["output"]["schema"]["type"], "array")

        local_summary, = json.loads((ROOT / CSV_SUMMARY_MANIFEST.lstrip("/")).read_bytes())["services"]
        self.assertEqual((local_summary["id"], local_summary["status"]), ("csv-summary", "local"))
        self.assertIs(local_summary["purchase_enabled"], False)
        self.assertIs(local_summary["public_invoke_enabled"], False)
        self.assertNotIn("public_quote", local_summary)
        self.assertEqual(urljoin(CSV_SUMMARY_MANIFEST, local_summary["sample_input"]), CSV_SAMPLE)

    def test_installed_runtime_serves_catalog_and_invocable_example(self):
        with tempfile.TemporaryDirectory() as work:
            database = Path(work) / "missing.sqlite3"
            server = subprocess.Popen(
                [sys.executable, str(ROOT / "runtime/serve.py"), str(database), "--port", "0",
                 "--web-root", str(DIST)], stdout=subprocess.PIPE, text=True,
            )
            try:
                origin = server.stdout.readline().strip().split()[-1]
                with urlopen(origin, timeout=5) as response:
                    parser = ServiceLinks()
                    parser.feed(response.read().decode("utf-8"))
                catalog_url = urljoin(origin, parser.links[0])
                with urlopen(catalog_url, timeout=5) as response:
                    catalog = json.load(response)
                service = next(item for item in catalog["services"] if item["id"] == "csv-to-records")
                with urlopen(urljoin(catalog_url, service["sample_input"]), timeout=5) as response:
                    result = subprocess.run(
                        [sys.executable, "-m", "workers.local.services", "invoke", service["id"], "-"],
                        cwd=ROOT, input=response.read(), capture_output=True, check=True, timeout=5,
                    )
                self.assertEqual(json.loads(result.stdout)[0]["amount"], "9007199254740993")
                for private_path in ("/api/csv-offer", "/api/csv-orders", "/api/json-offer", "/api/json-orders"):
                    with self.assertRaises(HTTPError) as failure:
                        urlopen(origin + private_path, timeout=5)
                    self.assertEqual(failure.exception.code, 404)
                    failure.exception.close()
                self.assertFalse(database.exists())
            finally:
                server.terminate()
                server.wait(timeout=5)
                server.stdout.close()

    def test_only_allowlisted_contract_files_ship(self):
        files = {
            "/" + path.relative_to(DIST).as_posix()
            for path in (DIST / "contracts").rglob("*") if path.is_file()
        }
        self.assertEqual(files, {PROFILE, SAMPLE, CONTRACT, CATALOG, CSV_SAMPLE, "/contracts/examples/text-inference.json",
                                 INFERENCE_QUOTE, INFERENCE_RESULT, "/contracts/text-inference-pilot.json"} | EXAMPLES)
        for path in ("/contracts/service-profile/README.md", "/contracts/service-profile/test_profile.py",
                     CSV_SUMMARY_MANIFEST, "/contracts/csv-private-delivery.md", "/contracts/csv-demo-order.schema.json",
                     "/contracts/csv-demo-result.schema.json", "/contracts/json-normalize.service.json",
                     "/contracts/examples/json-normalize.json", "/contracts/json-private-delivery.md",
                     "/api/json-offer", "/api/json-orders", "/api/orders/json-demo-001/result", "/deploy/web/Caddyfile", "/runtime/serve.py",
                     "/api/orders/sample-001/result", "/api/csv-offer", "/api/csv-orders", "/.env"):
            with self.subTest(path=path):
                with self.assertRaises(HTTPError) as failure:
                    urlopen(self.origin + path, timeout=5)
                self.assertEqual(failure.exception.code, 404)
                failure.exception.close()


if __name__ == "__main__":
    unittest.main()
