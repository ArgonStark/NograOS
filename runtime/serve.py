#!/usr/bin/env python3
"""Serve admission snapshots and an optional Mission Control build on loopback."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import re
import sqlite3
from urllib.parse import urlsplit

import context_channel

ROUTE = re.compile(r"/api/orders/([a-zA-Z0-9_-]{1,64})/(snapshot|result)")


def read_delivery(db, order_id):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").fetchone():
        return None
    return db.execute("""
        SELECT state,queued_s,started_s,ended_s,worker,result_json,
               (SELECT SUM(inference_ms) FROM delivery_rows WHERE order_id=d.order_id)
        FROM deliveries d WHERE d.order_id=?
    """, (order_id,)).fetchone()


def read_tool_events(db, order_id, mission_id):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_tool_events'").fetchone():
        return []
    cursor = db.cursor()
    cursor.row_factory = sqlite3.Row
    return [dict(row) for row in cursor.execute("""
        SELECT event_id, at_unix_s, document_id, tool, status, reason, byte_count
        FROM local_tool_events WHERE order_id=? AND mission_id=?
        ORDER BY event_id DESC LIMIT 20
    """, (order_id, mission_id))]


def add_tool_stop(db, snapshot):
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_tool_stops'").fetchone():
        stop = db.execute("SELECT stopped_unix_s FROM local_tool_stops WHERE order_id=? AND mission_id=?",
                          (snapshot["order_id"], snapshot.get("mission_id"))).fetchone()
        if stop:
            snapshot["steps"].append({"status": "local_tools_stopped", "at_unix_s": stop[0]})
            snapshot["steps"].sort(key=lambda step: step["at_unix_s"])


def add_delivery(snapshot, delivery):
    if delivery:
        state, queued, started, ended, worker, _, elapsed = delivery
        snapshot["status"] = state
        snapshot["worker"] = worker
        for label, when in (("queued", queued), ("running", started), (state, ended)):
            if when is not None:
                snapshot["steps"].append({"status": label, "at_unix_s": when})
        snapshot["completed_inference_ms"] = elapsed or 0
    return snapshot


def add_model_context(db, snapshot):
    order_id = snapshot["order_id"]
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_checks'").fetchone():
        return
    if not db.execute("SELECT 1 FROM context_checks WHERE order_id=?", (order_id,)).fetchone():
        return
    check = context_channel.status(db, order_id)
    summary = {"state": check["state"]}
    if check["state"] in ("fits", "too_large"):
        report = check["report"]
        summary.update(valid_until_unix_s=check["valid_until_unix_s"],
                       context_tokens=report["context_tokens"],
                       reserved_output_tokens=report["reserved_output_tokens"],
                       prompt_tokens=[doc["prompt_tokens"] for doc in report["documents"]])
    snapshot["model_context"] = summary


def handler_for(database, web_root=None, *, order_id=None):
    uri = database.resolve().as_uri() + "?mode=ro"
    files = {}
    if web_root is not None:
        root = web_root.resolve(strict=True)
        index = root / "index.html"
        if not index.is_file() or not index.resolve().is_relative_to(root):
            raise ValueError("Missing Mission Control index.html")
        files["/"] = files["/index.html"] = index
        manifest = Path(__file__).with_name("public-contract-files.json")
        for name in json.loads(manifest.read_text(encoding="utf-8")):
            path = root / "contracts" / name
            if path.is_file() and path.resolve().is_relative_to(root):
                files["/contracts/" + name] = path
        for name in ("brand/nogra-mark.svg", "favicon.svg", "favicon-32.png",
                     "ens/index.html", "ens/authority.js", "ens/licenses.txt"):
            path = root / name
            if path.is_file() and path.resolve() == path:
                files["/" + name] = path
        if "/ens/index.html" in files:
            files["/ens/"] = files["/ens/index.html"]
        for directory in ("assets", "fonts"):
            for path in (root / directory).rglob("*"):
                if path.is_file() and path.resolve().is_relative_to(root):
                    files["/" + path.relative_to(root).as_posix()] = path

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            if order_id is None:
                super().log_message(fmt, *args)

        def reply(self, status, data, kind="application/json"):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            port = self.server.server_port
            if self.headers.get("Host") not in {f"127.0.0.1:{port}", f"localhost:{port}"}:
                self.reply(403, b'{"error":"invalid_host"}')
                return
            path = urlsplit(self.path).path
            route = ROUTE.fullmatch(path)
            if route:
                if order_id is not None and route[1] != order_id:
                    self.reply(404, b'{"error":"not_found"}')
                    return
                try:
                    db = sqlite3.connect(uri, uri=True, timeout=1)
                    try:
                        db.execute("BEGIN")
                        row = db.execute("SELECT snapshot_json FROM admissions WHERE order_id = ?",
                                         (route[1],)).fetchone()
                        if row is None:
                            self.reply(404, b'{"error":"not_found"}')
                            return
                        snapshot = json.loads(row[0])
                        if not isinstance(snapshot, dict) or snapshot.get("order_id") != route[1]:
                            raise ValueError("mismatched stored snapshot")
                        if route[2] == "result" and snapshot.get("service_id") == "text-inference":
                            self.reply(404, b'{"error":"result_unavailable"}')
                            return
                        if route[2] == "snapshot":
                            add_model_context(db, snapshot)
                            events = read_tool_events(db, route[1], snapshot.get("mission_id"))
                            if events:
                                snapshot["local_tool_events"] = events
                        delivery = read_delivery(db, route[1])
                        paid = None
                        if delivery and route[2] == "snapshot" and db.execute(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='paid_deliveries'"
                        ).fetchone():
                            paid = db.execute("SELECT receipt_json FROM paid_deliveries WHERE order_id=?",
                                              (route[1],)).fetchone()
                        if route[2] == "snapshot":
                            add_delivery(snapshot, delivery)
                            add_tool_stop(db, snapshot)
                    finally:
                        db.close()
                    if route[2] == "result":
                        if not delivery or delivery[0] != "delivered":
                            self.reply(404, b'{"error":"result_unavailable"}')
                            return
                        self.reply(200, delivery[5].encode("utf-8"))
                    else:
                        if paid:
                            snapshot["receipt"] = json.loads(paid[0])
                        self.reply(200, json.dumps(snapshot).encode("utf-8"))
                    return
                except (sqlite3.Error, ValueError, TypeError):
                    self.reply(503, b'{"error":"snapshot_unavailable"}')
                    return
            elif path in files:
                asset = files[path]
                try:
                    data = asset.read_bytes()
                except OSError:
                    self.reply(503, b'{"error":"asset_unavailable"}')
                    return
                self.reply(200, data, mimetypes.guess_type(asset.name)[0] or "application/octet-stream")
                return
            self.reply(404, b'{"error":"not_found"}')

    return Handler


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--web-root", type=Path, help="Mission Control dist directory")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(args.database, args.web_root)) as server:
        print(f"Mission snapshots at http://127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()
