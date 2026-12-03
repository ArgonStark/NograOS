import json
import re
import unittest
from pathlib import Path

from workers.local.extract import verify_row


HERE = Path(__file__).resolve().parent


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


class ServiceProfileTests(unittest.TestCase):
    def setUp(self):
        self.profile = load(HERE / "profile.json")
        self.sample = load(HERE / self.profile["sample_order"])
        self.contract_dir = (HERE / self.profile["contract"]).resolve().parent

    def test_demo_cannot_be_purchased(self):
        self.assertEqual(self.profile["status"], "demo")
        self.assertIs(self.profile["purchase_enabled"], False)
        self.assertEqual(self.profile["capability"], "evidence-extraction")

    def test_sample_and_contract_example_fit_the_published_input(self):
        spec = self.profile["input"]
        fields = spec["required_fields"]
        docs = fields["documents"]
        item = docs["items"]
        self.assertIs(spec["additional_fields"], False)
        self.assertIs(item["additional_fields"], False)
        for path in (HERE / self.profile["sample_order"], self.contract_dir / "examples/order.json"):
            with self.subTest(path=path.name):
                order = load(path)
                self.assertLessEqual(path.stat().st_size, spec["max_request_bytes"])
                self.assertEqual(order.keys(), fields.keys())
                for key in ("version", "network", "asset"):
                    self.assertEqual(order[key], fields[key]["const"])
                self.assertIsNotNone(re.fullmatch(fields["order_id"]["pattern"], order["order_id"]))
                amount = fields["max_amount_atomic"]
                self.assertIsNotNone(re.fullmatch(amount["pattern"], order["max_amount_atomic"]))
                self.assertLessEqual(int(order["max_amount_atomic"]), int(amount["maximum_decimal"]))
                window = fields["delivery_window_secs"]
                self.assertLessEqual(window["minimum"], order["delivery_window_secs"])
                self.assertLessEqual(order["delivery_window_secs"], window["maximum"])
                self.assertTrue(order["question"].strip())
                self.assertLessEqual(len(order["question"].encode()), fields["question"]["max_utf8_bytes"])
                documents = order["documents"]
                self.assertLessEqual(docs["min_items"], len(documents))
                self.assertLessEqual(len(documents), docs["max_items"])
                self.assertEqual(len({d[docs["unique_by"]] for d in documents}), len(documents))
                total = 0
                for document in documents:
                    self.assertEqual(document.keys(), item["required_fields"].keys())
                    self.assertIsNotNone(re.fullmatch(item["required_fields"]["id"]["pattern"], document["id"]))
                    self.assertTrue(document["text"].strip())
                    size = len(document["text"].encode())
                    self.assertLessEqual(size, item["required_fields"]["text"]["max_utf8_bytes"])
                    total += size
                self.assertLessEqual(total, docs["max_total_text_utf8_bytes"])

    def test_delivered_examples_match_the_worker(self):
        output = self.profile["output"]
        fields = output["required_fields"]
        for order, result in [
            (self.sample, output["example"]),
            (load(self.contract_dir / "examples/order.json"), load(self.contract_dir / "examples/result.json")),
        ]:
            self.assertEqual(result.keys(), fields.keys())
            self.assertEqual(result["order_id"], order["order_id"])
            self.assertEqual([row["id"] for row in result["rows"]], [doc["id"] for doc in order["documents"]])
            for doc, row in zip(order["documents"], result["rows"]):
                self.assertEqual(row.keys(), fields["rows"]["items"]["required_fields"].keys())
                self.assertEqual(verify_row(doc, {"answer": row["answer"], "evidence": row["evidence"]}), row)
