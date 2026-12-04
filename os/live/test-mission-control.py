#!/usr/bin/env python3
"""Stage Mission Control, submit the boot sample, and open the installed runtime."""
import argparse
import configparser
import json
from pathlib import Path
import runpy
import shlex
import subprocess
import sys
import tempfile
from urllib.request import urlopen


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("intake", type=Path, help="built nogra-intake executable")
    parser.add_argument("dist", type=Path, help="built Mission Control web directory")
    parser.add_argument("--chromium", type=Path, help="also render the launch URL in a headless browser")
    args = parser.parse_args()
    src = Path(__file__).resolve().parents[2]

    with tempfile.TemporaryDirectory() as work:
        root = Path(work).resolve()
        subprocess.run([src / "os/live/install-mission-control.sh", src, root, args.dist], check=True)
        launcher = configparser.ConfigParser(interpolation=None)
        launcher.read(root / "usr/share/applications/nogra-mission-control.desktop")
        command, launch_url = shlex.split(launcher["Desktop Entry"]["Exec"])
        assert (command, launch_url) == ("xdg-open", "http://127.0.0.1:8765/?order=sample-001")
        units = root / "etc/systemd/system"
        assert (units / "multi-user.target.wants/nogra-mission-control.service").resolve() == (
            units / "nogra-mission-control.service"
        )
        db = root / "orders.sqlite3"
        intake = subprocess.check_output([args.intake.resolve(), db, src / "contracts/examples/order.json"])
        expected = json.loads(intake)
        assert expected["order_id"] == "sample-001" and expected["status"] == "quoted"
        lib = root / "usr/local/lib/nogra"

        event = json.loads(subprocess.check_output([
            sys.executable, lib / "local_tool.py", db, "sample-001", "notice", "count-document-bytes",
        ]))
        assert event["status"] == "completed" and event["byte_count"] == 39
        denied = subprocess.run([
            sys.executable, lib / "local_tool.py", db, "sample-001", "notice", "read-file",
        ], capture_output=True, check=False)
        rejection = json.loads(denied.stdout)
        assert denied.returncode == 1 and rejection["reason"] == "tool_not_allowed"
        before = db.read_bytes()

        with subprocess.Popen([
            sys.executable, lib / "serve.py", db, "--web-root", root / "usr/share/nogra/mission-control",
            "--port", "0",
        ], stdout=subprocess.PIPE, text=True) as server:
            try:
                line = server.stdout.readline().strip()
                assert line.startswith("Mission snapshots at http://127.0.0.1:"), line
                origin = line.split()[-1]
                runpy.run_path(str(lib / "mission-control-ready.py"))["check"](origin)
                with urlopen(origin + "/api/orders/sample-001/snapshot", timeout=5) as reply:
                    actual = json.load(reply)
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
