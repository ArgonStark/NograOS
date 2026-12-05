import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from workers.local import json_normalize as worker


ROOT = Path(__file__).resolve().parents[2]
MANIFEST = ROOT / "contracts/json-normalize.service.json"
NORMALIZED = '{"a":[true,null],"amount":1e-2,"z":"نمونه"}'
EXPECTED_SHA256 = "c6fae47904f94b2d2e691d39349b6863f823b9d50bc9659f80af8a1c34beb4f5"


def run_worker(data, args=("workers.local.json_normalize",)):
    return subprocess.run([sys.executable, "-B", "-m", *args], input=data, capture_output=True, cwd=ROOT, timeout=5)


@unittest.skipUnless(sys.platform.startswith("linux"), "the worker requires Linux seccomp")
class JsonNormalizeTests(unittest.TestCase):
    def test_manifest_and_registry_match_the_canonical_utf8_result(self):
        service, = json.loads(MANIFEST.read_bytes())["services"]
        self.assertEqual(service["input"]["limits"], worker.LIMITS)
        self.assertEqual(service["worker"]["max_seconds"], worker.MAX_SECONDS)
        self.assertEqual(service["worker"]["max_memory_bytes"], worker.MAX_MEMORY_BYTES)
        self.assertEqual(set(service["output"]["schema"]["properties"]["error"]["enum"]), worker.ERRORS)
        self.assertFalse(service["public_invoke_enabled"])
        self.assertFalse(service["purchase_enabled"])
        sample = (ROOT / "contracts" / service["sample_input"]).read_bytes()
        equivalent = '{"amount":1e-2,"z":"\\u0646\\u0645\\u0648\\u0646\\u0647","a":[true,null]}'
        first = run_worker(sample)
        normalized = run_worker(equivalent.encode("utf-8"), ("workers.local.services", "invoke", worker.SERVICE))
        self.assertEqual((first.returncode, normalized.returncode), (0, 0), (first.stderr, normalized.stderr))
        self.assertEqual(first.stdout, normalized.stdout)
        self.assertEqual(json.loads(first.stdout), {"version": 1, "service_id": worker.SERVICE, "valid": True,
            "canonical_json": NORMALIZED, "canonical_sha256": EXPECTED_SHA256})
        self.assertEqual(sha := hashlib.sha256(NORMALIZED.encode("utf-8")).hexdigest(), EXPECTED_SHA256)
        self.assertEqual(json.loads(run_worker(NORMALIZED.encode("utf-8")).stdout)["canonical_sha256"], sha)

    def test_malformed_duplicate_depth_unicode_and_bounded_numbers(self):
        cases = [(b'{"a":[{"x":1,"\\u0078":2}]}', "duplicate_key"), (b'{"private-contents":', "invalid_json"),
                 (b'"\xff"', "invalid_utf8"), (b'"\\ud800"', "invalid_unicode"), (b'\xef\xbb\xbf{}', "invalid_json"),
                 (b"NaN", "invalid_json"), (b"1e309", "number_limit"), (b"9" * 65, "number_limit"),
                 (b"[" * 33 + b"0" + b"]" * 33, "depth_limit"), (b"[" * 2000 + b"0" + b"]" * 2000, "depth_limit"),
                 (b"[" + b"0," * 2047 + b"0]", "value_limit")]
        for data, error in cases:
            with self.subTest(error=error, size=len(data)):
                reply = run_worker(data)
                self.assertEqual((reply.returncode, reply.stderr), (0, b""))
                self.assertEqual(json.loads(reply.stdout), {"version": 1, "service_id": worker.SERVICE,
                                                            "valid": False, "error": error})
                self.assertNotIn(b"private-contents", reply.stdout)
        exact = json.loads(run_worker(b"[9007199254740993,1e-308,-0.00,10,1.2300,42]").stdout)
        self.assertEqual(exact["canonical_json"], "[9007199254740993,1e-308,0,1e1,123e-2,42]")
        self.assertTrue(json.loads(run_worker(b"[" * 32 + b"null" + b"]" * 32).stdout)["valid"])

    def test_exact_utf8_byte_boundary_and_oversize(self):
        data = ('"' + 'é' * 8191 + '"').encode("utf-8")
        self.assertEqual(len(data), worker.LIMITS["max_input_bytes"])
        reply = run_worker(data)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        normalized = json.loads(reply.stdout)
        self.assertEqual(normalized["canonical_json"].encode("utf-8"), data)
        self.assertLessEqual(len(reply.stdout), worker.MAX_RESULT_BYTES)
        self.assertEqual(json.loads(run_worker(data + b" ").stdout)["error"], "input_too_large")
        prefix, suffix = b"[" + b"10," * 1000 + b'"', b'"]'
        expands = prefix + b"a" * (worker.LIMITS["max_input_bytes"] - len(prefix) - len(suffix)) + suffix
        self.assertEqual(json.loads(run_worker(expands).stdout)["error"], "canonical_too_large")

    def test_sandbox_blocks_owner_files_descriptors_network_and_extra_memory(self):
        script = """
import errno, mmap, os, socket, sys
from workers.local.json_normalize import constrain, MAX_MEMORY_BYTES

path, fd = sys.argv[1], int(sys.argv[2])
constrain()
for operation in (lambda: open(path, 'rb'), lambda: os.stat(path), lambda: os.read(fd, 1),
                  lambda: mmap.mmap(fd, 1), socket.socket):
    try:
        operation()
    except PermissionError:
        continue
    raise SystemExit(3)
try:
    mmap.mmap(-1, MAX_MEMORY_BYTES + 4096)
except OSError as error:
    if error.errno == errno.ENOMEM:
        os.write(1, b'blocked')
        raise SystemExit(0)
raise SystemExit(4)
"""
        with tempfile.NamedTemporaryFile() as private:
            private.write(b"synthetic-private-file")
            private.flush()
            reply = subprocess.run([sys.executable, "-B", "-c", script, private.name, str(private.fileno())],
                                   cwd=ROOT, pass_fds=(private.fileno(),), capture_output=True, timeout=5)
        self.assertEqual((reply.returncode, reply.stdout, reply.stderr), (0, b"blocked", b""))

    def test_waiting_for_stdin_eof_times_out(self):
        proc = subprocess.Popen([sys.executable, "-B", "-m", "workers.local.json_normalize"],
                                cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        with proc:
            try:
                proc.stdin.write(b"{}")
                proc.stdin.flush()
                self.assertEqual(proc.wait(timeout=4), 124)
                self.assertEqual(proc.stdout.read(), b"")
            finally:
                if proc.poll() is None:
                    proc.kill()


if __name__ == "__main__":
    unittest.main()
