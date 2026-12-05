#!/usr/bin/env python3
"""Stage and roll back the buyer catalog entirely on loopback."""
import argparse
from contextlib import contextmanager
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
from threading import Thread
from urllib.request import build_opener, ProxyHandler

ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = ROOT / "packages/a2a-service-directory"
SMOKE = DIRECTORY / "smoke.mjs"
STALE_ERROR = "A2A catalog differs from the staged Mission Control catalog"


class StagedWeb(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


@contextmanager
def web_origin(path):
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(StagedWeb, directory=path)) as server:
        worker = Thread(target=server.serve_forever)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            worker.join()


@contextmanager
def a2a_origin(package):
    with subprocess.Popen(["node", package / "server.mjs", "--port", "0"], cwd=ROOT,
                          stdout=subprocess.PIPE, text=True) as server:
        try:
            if not select.select([server.stdout], [], [], 5)[0]:
                raise RuntimeError("Staged A2A did not start")
            address = server.stdout.readline().strip()
            if not address.startswith("http://127.0.0.1:") or not address.endswith("/.well-known/agent-card.json"):
                raise RuntimeError("Missing loopback A2A address")
            yield address.removesuffix("/.well-known/agent-card.json")
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)


def stage_catalog(reference, web_file, a2a_file):
    for destination in (web_file, a2a_file):
        shutil.copyfile(reference, destination)
    expected = reference.read_bytes()
    if web_file.read_bytes() != expected or a2a_file.read_bytes() != expected:
        raise RuntimeError("Staged web and A2A catalog bytes differ")
    return expected


def check_stage(name, reference, web, package, expected, *, stale_reference=None, pilot=False):
    local_http = build_opener(ProxyHandler({}))
    with local_http.open(f"{web}/contracts/services.json", timeout=5) as response:
        if response.read(len(expected) + 1) != expected:
            raise RuntimeError("Served web catalog bytes differ from the staged file")
    with a2a_origin(package) as directory:
        subprocess.run(["node", SMOKE, directory, reference], cwd=ROOT, timeout=15, check=True)
        if pilot:
            preflight = subprocess.check_output(["node", DIRECTORY / "inference-preflight.mjs", web, directory, reference],
                                                cwd=ROOT, timeout=15)
            policy = json.loads((ROOT / "contracts/text-inference-pilot.json").read_bytes())
            verified = json.loads(preflight)
            if verified["status"] != "profile_ready" or verified["limits"] != policy:
                raise RuntimeError("Staged A2A/Web preflight disagrees with the dedicated pilot policy")
        if stale_reference is not None:
            stale = subprocess.run(["node", SMOKE, directory, stale_reference], cwd=ROOT, timeout=15,
                                   capture_output=True, text=True)
            if stale.returncode != 1 or STALE_ERROR not in stale.stderr:
                raise RuntimeError("A2A failed to report the expected stale-catalog error")
    print(json.dumps({"stage": name, "catalog_sha256": hashlib.sha256(expected).hexdigest(),
                      "web_bytes": "matched", "a2a_sdk": "passed", "stale_rejected": stale_reference is not None}),
          flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--web-dist", type=Path, help="copy an existing Mission Control build for the web rehearsal")
    parser.add_argument("--dedicated-inference-pilot", action="store_true", help="stage the dedicated pilot quote limits")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="nogra-market-catalog-") as temporary:
        root = Path(temporary)
        web = root / "web"
        a2a = root / "a2a"
        package = a2a / "packages/a2a-service-directory"
        package.mkdir(parents=True)
        for file in ("server.mjs", "directory.mjs"):
            shutil.copyfile(DIRECTORY / file, package / file)
        (package / "node_modules").symlink_to(DIRECTORY / "node_modules", target_is_directory=True)
        web_file = web / "contracts/services.json"
        a2a_file = a2a / "contracts/services.json"
        default = root / "default.json"
        opt_in = root / "opt-in.json"
        render = ["node", ROOT / "deploy/web/render-service-catalog.mjs"]
        default.write_bytes(subprocess.check_output(render, cwd=ROOT, timeout=10))
        if args.web_dist is not None:
            shutil.copytree(args.web_dist, web)
            if web_file.read_bytes() != default.read_bytes():
                raise RuntimeError("The web build must contain the current default catalog")
        else:
            web_file.parent.mkdir(parents=True)
            if args.dedicated_inference_pilot:
                examples = web_file.parent / "examples"
                examples.mkdir()
                shutil.copyfile(ROOT / "contracts/examples/text-inference-quote.json", examples / "text-inference-quote.json")
                schema = "text-inference-result-v2.schema.json"
                shutil.copyfile(ROOT / "contracts" / schema, web_file.parent / schema)
        a2a_file.parent.mkdir(parents=True)
        baseline = stage_catalog(default, web_file, a2a_file)
        with web_origin(web) as origin:
            check_stage("default", default, origin, package, baseline)
            subprocess.run(["node", "--test", "runtime/buyer-gateway.test.mjs",
                            "deploy/web/render-service-catalog.test.mjs", str(DIRECTORY / "directory.test.mjs")],
                           cwd=ROOT, timeout=30, check=True)
            subprocess.run([sys.executable, "-B", "deploy/web/smoke-inference-quotes.py", "-v",
                            "ParallelModelSlotSmoke", "InferenceQuoteRolloutSmoke"], cwd=ROOT, timeout=120, check=True)
            for suite in ("test_buyer_gateway.py", "test_inference_dispatch.py"):
                subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "runtime", "-p", suite, "-v"],
                               cwd=ROOT, timeout=75, check=True)
            flag = "--dedicated-inference-pilot" if args.dedicated_inference_pilot else "--text-inference-quotes"
            opt_in.write_bytes(subprocess.check_output([*render, flag], cwd=ROOT, timeout=10))
            try:
                enabled = stage_catalog(opt_in, web_file, a2a_file)
                check_stage("opt-in", opt_in, origin, package, enabled, stale_reference=default,
                            pilot=args.dedicated_inference_pilot)
            finally:
                restored = stage_catalog(default, web_file, a2a_file)
                check_stage("rollback", default, origin, package, restored)


if __name__ == "__main__":
    main()
