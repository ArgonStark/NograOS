import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

from workers.local.csv_summary import LIMITS, MAX_SECONDS, summarize_csv


ROOT = Path(__file__).resolve().parents[2]
COMMAND = [sys.executable, "-B", "-m", "workers.local.csv_summary"]


def run_worker(data, *args):
    return subprocess.run([*COMMAND, *args], input=data, capture_output=True, cwd=ROOT, timeout=5)


class CsvSummaryTests(unittest.TestCase):
    def test_summary_is_typed_and_omits_cells(self):
        raw = 'id,یادداشت\r\n1,"one\r\nprivate sample"\r\n2,\r\n'.encode("utf-8-sig")
        run = run_worker(raw)
        self.assertEqual((run.returncode, run.stderr), (0, b""))
        self.assertNotIn(b"private sample", run.stdout)
        self.assertEqual(json.loads(run.stdout), {
            "version": 1, "service_id": "csv-summary", "headers": ["id", "یادداشت"],
            "column_count": 2, "row_count": 2,
        })

    def test_header_only_works_without_file_or_network_io(self):
        with patch("builtins.open", side_effect=AssertionError("file access")), \
             patch("io.open", side_effect=AssertionError("file access")), \
             patch("socket.socket", side_effect=AssertionError("network access")):
            self.assertEqual(summarize_csv(io.BytesIO(b"name,value\n")), {
                "version": 1, "service_id": "csv-summary", "headers": ["name", "value"],
                "column_count": 2, "row_count": 0,
            })
        run = run_worker(b"name\n", "not-a-parameter.csv")
        self.assertEqual((run.returncode, run.stdout, run.stderr),
                         (2, b"", b"csv-summary: expected CSV on stdin\n"))

    def test_byte_and_row_limits(self):
        raw = b"h\n" + "é".encode() * ((LIMITS["max_input_bytes"] - 2) // 2)
        rows = b"h\n" + b"1\n" * LIMITS["max_data_rows"]
        for data, expected in ((raw, 1), (rows, LIMITS["max_data_rows"])):
            with self.subTest(expected=expected):
                run = run_worker(data)
                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertEqual(json.loads(run.stdout)["row_count"], expected)
        for data in (raw + b"x", rows + b"1\n"):
            run = run_worker(data)
            self.assertEqual((run.returncode, run.stdout), (2, b""))

    def test_malformed_input_fails_without_content_or_partial_result(self):
        bad_inputs = (b"", b"x,x\n", b"x,y\n1\n", b"x\n\xff", b"x\n\"private unterminated value")
        for raw in bad_inputs:
            with self.subTest(raw=raw):
                run = run_worker(raw)
                self.assertEqual((run.returncode, run.stdout, run.stderr),
                                 (2, b"", b"csv-summary: invalid CSV or input limit exceeded\n"))

    def test_timeout_covers_waiting_for_eof(self):
        with subprocess.Popen(COMMAND, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, cwd=ROOT) as worker:
            try:
                self.assertEqual(worker.wait(timeout=5), 124)
                self.assertEqual(worker.stdout.read(), b"")
                self.assertEqual(worker.stderr.read(), b"csv-summary: timeout\n")
            finally:
                if worker.poll() is None:
                    worker.kill()

    def test_manifest_sample_runs_offline(self):
        path = ROOT / "contracts" / "csv-summary.service.json"
        manifest = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(manifest["version"], 1)
        service, = manifest["services"]
        self.assertEqual(service["id"], "csv-summary")
        self.assertIs(service["purchase_enabled"], False)
        self.assertIs(service["public_invoke_enabled"], False)
        self.assertEqual(service["worker"]["command"], ["python3", *COMMAND[1:]])
        self.assertEqual(service["input"]["limits"], LIMITS)
        self.assertEqual(service["worker"]["max_seconds"], MAX_SECONDS)
        files = json.loads((ROOT / "runtime" / "public-contract-files.json").read_text(encoding="utf-8"))
        self.assertNotIn(path.name, files)

        run = run_worker((path.parent / service["sample_input"]).read_bytes())
        self.assertEqual((run.returncode, run.stderr), (0, b""))
        self.assertEqual(json.loads(run.stdout), {
            "version": 1, "service_id": "csv-summary", "headers": ["record_id", "amount", "note"],
            "column_count": 3, "row_count": 2,
        })
