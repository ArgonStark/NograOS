#!/usr/bin/env python3
"""Stage Mission Control, submit the boot sample, and open the installed runtime."""
import argparse
import configparser
import filecmp
import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys
import tempfile
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import urlopen

from agent_install_preflight import check_agent, check_private_inputs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("intake", type=Path, help="built nogra-intake executable")
    parser.add_argument("dist", type=Path, help="built Mission Control web directory")
    parser.add_argument("--chromium", type=Path, help="also render the launch URL in a headless browser")
    parser.add_argument("--check-local-agent-model", action="store_true",
                        help="also ask the configured loopback model for a root disk plan")
    args = parser.parse_args()
    src = Path(__file__).resolve().parents[2]

    with tempfile.TemporaryDirectory() as work:
        root = Path(work).resolve()
        subprocess.run([src / "os/live/install-mission-control.sh", src, root, args.dist], check=True)
        web = root / "usr/share/nogra/mission-control"
        built = {p.relative_to(args.dist) for p in args.dist.rglob("*") if p.is_file()}
        installed = {p.relative_to(web) for p in web.rglob("*") if p.is_file()}
        assert installed == built and all(filecmp.cmp(web / p, args.dist / p, shallow=False) for p in built)
        check_agent(root, check_local_model=args.check_local_agent_model)
        check_private_inputs(src)
        launcher = configparser.ConfigParser(interpolation=None)
        launcher.read(root / "usr/share/applications/nogra-mission-control.desktop")
        command, launch_url = shlex.split(launcher["Desktop Entry"]["Exec"])
        assert (command, launch_url) == ("xdg-open", "http://127.0.0.1:8765/?order=sample-001")
        assert launcher["Desktop Entry"]["Name"] == "NograOS Browser Sample"
        native = configparser.ConfigParser(interpolation=None)
        native.read(root / "usr/share/applications/nogra-mission-view.desktop")
        entry = native["Desktop Entry"]
        assert entry["Name"] == "NograOS Mission Control"
        assert shlex.split(entry["Exec"]) == ["/usr/bin/python3", "-B", "/usr/local/lib/nogra/mission_view.py"]
        units = root / "etc/systemd/system"
        assert (units / "multi-user.target.wants/nogra-mission-control.service").resolve() == (
            units / "nogra-mission-control.service"
        )
        db = root / "orders.sqlite3"
        intake = subprocess.check_output([args.intake.resolve(), db, src / "contracts/examples/order.json"])
        expected = json.loads(intake)
        assert expected["order_id"] == "sample-001" and expected["status"] == "quoted"
        lib = root / "usr/local/lib/nogra"

        for name in ("workspace_unittest.py", "workspace_test_driver.py", "workspace_change.py", "workspace_suggest.py",
                     "context_fit.py", "model_context.py", "benchmarks/text-inference-acer.json"):
            assert filecmp.cmp(lib / name, src / "workers/local" / name, shallow=False)
            assert not (web / name).exists()

        launcher.read(root / "usr/share/applications/nogra-new-mission.desktop")
        command = shlex.split(launcher["Desktop Entry"]["Exec"])
        assert command == ["/usr/bin/python3", "-B", "/usr/local/lib/nogra/desktop_quote.py"]
        sys.path.insert(0, str(lib))
        import desktop_quote
        import serve
        import threading
        with patch.dict(os.environ, {"XDG_STATE_HOME": str(root / "personal-state")}), \
                patch.object(desktop_quote, "INTAKE", args.intake.resolve()):
            personal = desktop_quote.personal_database()
            order = json.loads((src / "contracts/examples/order.json").read_text())
            document = {"id": "document", "text": "کافه opens at 09:00."}
            order.update(order_id="own-quote", documents=[document])
            own = desktop_quote.submit(personal, order)
            assert own["status"] == "quoted" and own["receipt"] is None
            assert desktop_quote.submit(personal, order) == own
            rejected = desktop_quote.submit(personal, dict(order, order_id="over-budget", max_amount_atomic="1"))
            assert rejected["guard"]["reason"] == "over_budget"
            assert personal.stat().st_mode & 0o077 == 0 and personal.parent.stat().st_mode & 0o077 == 0
            counted = desktop_quote.count_document(personal, "own-quote")
            assert counted["status"] == "completed" and counted["byte_count"] == len(document["text"].encode())
            assert desktop_quote.count_document(personal, "own-quote") == counted
            expiring = desktop_quote.submit(personal, dict(order, order_id="expired-on-click"))
            with patch("local_tool.time.time", return_value=expiring["quote"]["deadline_unix_s"]), \
                    patch("local_tool.subprocess.run") as child:
                refused = desktop_quote.count_document(personal, "expired-on-click")
                assert (refused["status"], refused["reason"], refused["byte_count"]) == ("denied", "deadline_elapsed", None)
                child.assert_not_called()
        with serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.handler_for(personal, order_id="own-quote")) as http:
            thread = threading.Thread(target=http.serve_forever)
            thread.start()
            try:
                orders = f"http://127.0.0.1:{http.server_port}/api/orders"
                with urlopen(orders + "/own-quote/snapshot", timeout=5) as response:
                    snapshot = json.load(response)
                    event, = snapshot.pop("local_tool_events")
                    assert event["event_id"] == counted["event_id"] and event["byte_count"] == counted["byte_count"]
                    assert snapshot == own
                try:
                    urlopen(orders + "/over-budget/snapshot", timeout=5)
                except HTTPError as exc:
                    assert exc.code == 404
                else:
                    raise AssertionError("The personal viewer exposed another saved quote")
            finally:
                http.shutdown()
                thread.join()

        event = json.loads(subprocess.check_output([
            sys.executable, lib / "local_tool.py", db, "sample-001", "notice", "count-document-bytes",
        ]))
        assert event["status"] == "completed" and event["byte_count"] == 39
        denied = subprocess.run([
            sys.executable, lib / "local_tool.py", db, "sample-001", "notice", "read-file",
        ], capture_output=True, check=False)
        rejection = json.loads(denied.stdout)
        assert denied.returncode == 1 and rejection["reason"] == "tool_not_allowed"
        requested = json.loads(subprocess.check_output([
            sys.executable, "-B", lib / "context_channel.py", "request", db, "sample-001",
        ]))
        assert requested == {"state": "pending"}
        before = db.read_bytes()

        # A stray file placed next to the installed logo must stay outside the runtime's static routes.
        (root / "usr/share/nogra/mission-control/brand/unlisted.svg").write_text("<svg/>")
        with subprocess.Popen([
            sys.executable, lib / "serve.py", db, "--web-root", root / "usr/share/nogra/mission-control",
            "--port", "0",
        ], stdout=subprocess.PIPE, text=True) as server:
            try:
                line = server.stdout.readline().strip()
                assert line.startswith("Mission snapshots at http://127.0.0.1:"), line
                origin = line.split()[-1]
                runpy.run_path(str(lib / "mission-control-ready.py"))["check"](origin)
                try:
                    urlopen(f"{origin}/brand/unlisted.svg", timeout=5).close()
                except HTTPError as error:
                    assert error.code == 404
                else:
                    raise AssertionError("an unlisted brand file was served")
                for name, mime in (("brand/nogra-mark.svg", "image/svg+xml"), ("favicon.svg", "image/svg+xml"),
                                   ("favicon-32.png", "image/png")):
                    with urlopen(f"{origin}/{name}", timeout=5) as reply:
                        assert reply.headers.get_content_type() == mime
                        assert reply.read() == (src / "apps/mission-control/public" / name).read_bytes()
                with urlopen(origin + "/api/orders/sample-001/snapshot", timeout=5) as reply:
                    actual = json.load(reply)
                    assert actual.pop("model_context") == {"state": "pending"}
                    history = actual.pop("local_tool_events")
                    assert actual == expected
                    assert history == [{k: record[k] for k in (
                        "event_id", "at_unix_s", "document_id", "tool", "status", "reason", "byte_count"
                    )} for record in (rejection, event)]
                if args.chromium:
                    rendered = subprocess.check_output([
                        args.chromium, "--headless", "--no-first-run", "--disable-background-networking",
                        "--user-data-dir=" + str(root / "browser"), "--virtual-time-budget=5000", "--dump-dom",
                        launch_url.replace("http://127.0.0.1:8765", origin),
                    ], timeout=45, text=True)
                    assert "Runtime: sample-001" in rendered and "mission-sample-001" in rendered
                    for evidence in ("count-document-bytes", "39 bytes", "read-file", "denied"):
                        assert evidence in rendered, evidence
            finally:
                server.terminate()
        assert db.read_bytes() == before
        print("Installed launcher and runtime served the original sample-001 quote.")


if __name__ == "__main__":
    main()
