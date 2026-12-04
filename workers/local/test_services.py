from contextlib import closing
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from workers.local.services import CATALOG, csv_records


ROOT = Path(__file__).resolve().parents[2]
CATALOG_DATA = json.loads(CATALOG.read_text(encoding="utf-8"))
LIMITS = next(s["input"]["limits"] for s in CATALOG_DATA["services"] if s["id"] == "csv-to-records")


def cli(*args, stdin=b""):
    return subprocess.run([sys.executable, "-m", "workers.local.services", *map(str, args)],
                          cwd=ROOT, input=stdin, capture_output=True, timeout=10)


class LocalServiceTests(unittest.TestCase):
    def test_discovered_services_and_csv_example(self):
        found = cli("discover")
        self.assertEqual(found.returncode, 0, found.stderr)
        catalog = json.loads(found.stdout)
        self.assertEqual(catalog, CATALOG_DATA)
        self.assertEqual([s["id"] for s in catalog["services"]], ["evidence-extraction", "csv-to-records", "text-inference"])
        for service in catalog["services"]:
            self.assertIs(service["purchase_enabled"], False)
            self.assertIs(service["public_invoke_enabled"], False)
        csv_service = catalog["services"][1]
        run = cli("invoke", csv_service["id"], CATALOG.parent / csv_service["sample_input"])
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), [
            {"record_id": "001", "amount": "9007199254740993", "note": "quoted, exact"},
            {"record_id": "002", "amount": "0.0100", "note": "نمونه"},
        ])

    def test_csv_stdin_supports_bom_multiline_quotes_and_empty_cells(self):
        raw = 'z,a\r\n"line 1\r\nline ""2""",\r\n'.encode("utf-8-sig")
        run = cli("invoke", "csv-to-records", "-", stdin=raw)
        self.assertEqual(run.returncode, 0, run.stderr)
        records = json.loads(run.stdout)
        self.assertEqual(list(records[0].items()), [("z", 'line 1\r\nline "2"'), ("a", "")])
        self.assertEqual(csv_records(io.BytesIO(b"x,y\n"), LIMITS), [])

    def test_csv_rejects_bad_input_without_partial_output(self):
        for raw in [b"", b"x,x\n", b"a,  \n", b"a,b\n1,2\n3\n", b"x\n\"unfinished",
                    b"x\n\xff", b"x" * (LIMITS["max_header_name_bytes"] + 1),
                    b",".join(str(i).encode() for i in range(LIMITS["max_columns"] + 1)),
                    b"x\n" + b"1\n" * (LIMITS["max_data_rows"] + 1),
                    b"x\n" + b"x" * (LIMITS["max_input_bytes"] - 1)]:
            with self.subTest(prefix=raw[:12]):
                run = cli("invoke", "csv-to-records", "-", stdin=raw)
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(run.stdout, b"")
                self.assertTrue(run.stderr.startswith(b"nogra-services:"))
        for raw in [b"x\n" + b"1\n" * LIMITS["max_data_rows"],
                    b"x\n" + b"x" * (LIMITS["max_input_bytes"] - 2)]:
            self.assertTrue(csv_records(io.BytesIO(raw), LIMITS))

    def test_extraction_reuses_existing_admission_guard(self):
        with tempfile.TemporaryDirectory() as work:
            database = Path(work) / "orders.sqlite3"
            with closing(sqlite3.connect(database)) as db, db:
                db.execute("CREATE TABLE admissions (order_id TEXT, request_json TEXT, snapshot_json TEXT)")
                db.execute("INSERT INTO admissions VALUES (?, ?, ?)",
                           ("denied", "{}", json.dumps({"status": "rejected"})))
            run = cli("invoke", "evidence-extraction", database, "denied", "--model", "local")
            self.assertNotEqual(run.returncode, 0)
            self.assertIn(b"order was declined", run.stderr)
            self.assertEqual(run.stdout, b"")
