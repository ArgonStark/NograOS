import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from extract import extract, load_order, verify_row


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.docs = [{"id": "a", "text": "Opens at noon."}, {"id": "b", "text": "Closed."}]
        self.order = {"order_id": "sample", "documents": self.docs, "question": "When?"}

    def test_order_and_null_evidence(self):
        replies = [{"answer": "noon", "evidence": "at noon"}, {"answer": None, "evidence": None}]
        with patch("extract.infer", side_effect=replies) as model:
            result = extract(self.order, time.time() + 10, "test-model", 8080)
        self.assertEqual(model.call_count, 2)
        self.assertEqual(result["rows"], [dict(id="a", **replies[0]), dict(id="b", **replies[1])])

    def test_cross_document_excerpt_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "excerpt"):
            verify_row(self.docs[0], {"answer": "closed", "evidence": "Closed."})

    def test_incomplete_pairs_and_extra_fields(self):
        for row in [{"answer": None, "evidence": "at noon"},
                    {"answer": "noon", "evidence": None},
                    {"answer": "noon", "evidence": "at noon", "id": "other"}]:
            with self.subTest(row=row), self.assertRaises(ValueError):
                verify_row(self.docs[0], row)

    def test_expired_order_never_reaches_model(self):
        with patch("extract.infer") as model, self.assertRaisesRegex(ValueError, "deadline"):
            extract(self.order, time.time() - 1, "test-model", 8080)
        model.assert_not_called()

    def test_readonly_admission(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "orders.sqlite3"
            with sqlite3.connect(path) as db:
                db.execute("CREATE TABLE admissions(order_id TEXT, request_json TEXT, snapshot_json TEXT)")
                for status, decision in [("quoted", "approved"), ("rejected", "denied")]:
                    snapshot = {"status": status, "guard": {"decision": decision},
                                "quote": {"deadline_unix_s": 100}}
                    db.execute("INSERT INTO admissions VALUES (?,?,?)",
                               (status, json.dumps(self.order), json.dumps(snapshot)))
            self.assertEqual(load_order(path, "quoted"), (self.order, 100))
            with self.assertRaisesRegex(ValueError, "declined"):
                load_order(path, "rejected")
            with self.assertRaisesRegex(ValueError, "unknown"):
                load_order(path, "absent")
