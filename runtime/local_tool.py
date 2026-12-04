#!/usr/bin/env python3
"""Run one owner-requested tool against one admitted order document."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import time


TOOL = "count-document-bytes"
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
SCHEMA = """
CREATE TABLE IF NOT EXISTS local_tool_events (
    event_id INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES admissions(order_id),
    mission_id TEXT NOT NULL, document_id TEXT NOT NULL, tool TEXT NOT NULL,
    owner_uid INTEGER NOT NULL, at_unix_s INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT NOT NULL, byte_count INTEGER
)
"""
STOP_SCHEMA = """
CREATE TABLE IF NOT EXISTS local_tool_stops (
    order_id TEXT PRIMARY KEY NOT NULL REFERENCES admissions(order_id),
    mission_id TEXT NOT NULL, owner_uid INTEGER NOT NULL, stopped_unix_s INTEGER NOT NULL
)
"""


def open_owner_database(path):
    # The containing directory also controls SQLite's journal and WAL files.
    path = path.absolute()
    file_info = path.lstat()
    parent = path.parent.stat()
    if not stat.S_ISREG(file_info.st_mode) or any(
        entry.st_uid != os.geteuid() or entry.st_mode & 0o022 for entry in (file_info, parent)
    ):
        raise ValueError("use an owner-controlled regular database and directory")
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def evaluate(snapshot, order, document_id, tool):
    if snapshot["status"] != "quoted" or snapshot["guard"]["decision"] != "approved":
        return "denied", "admission_not_approved", None
    if tool != TOOL:
        return "denied", "tool_not_allowed", None
    doc = next((doc for doc in order["documents"] if doc["id"] == document_id), None)
    if doc is None:
        return "denied", "document_out_of_scope", None
    data = doc["text"].encode("utf-8")
    if len(data) > 8192:
        return "denied", "document_too_large", None
    deadline = snapshot["quote"]["deadline_unix_s"]
    remaining = deadline - time.time()
    if remaining <= 0:
        return "denied", "deadline_elapsed", None
    try:
        child = subprocess.run(
            ["/usr/bin/wc", "-c"], input=data, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, env={"LC_ALL": "C"}, cwd="/",
            timeout=min(remaining, 2), check=True,
        )
    except subprocess.TimeoutExpired:
        return "failed", "tool_timed_out", None
    except (OSError, subprocess.CalledProcessError):
        return "failed", "tool_unavailable", None
    if time.time() >= deadline:
        return "failed", "deadline_elapsed", None
    reported = child.stdout.strip()
    if reported != str(len(data)).encode("ascii"):
        return "failed", "invalid_tool_output", None
    return "completed", "allowed_tool_for_order_document", int(reported)


def admission(db, order_id):
    row = db.execute("SELECT request_json, snapshot_json FROM admissions WHERE order_id = ?",
                     (order_id,)).fetchone()
    if row is None:
        raise ValueError("unknown admission")
    order, snapshot = map(json.loads, row)
    if order["order_id"] != order_id or snapshot["order_id"] != order_id:
        raise ValueError("inconsistent admission")
    return order, snapshot


def stop(db, order_id):
    if not ID.fullmatch(order_id):
        raise ValueError("invalid order ID")
    with db:
        # A running tool holds this lock through its result commit. After this
        # transaction commits, every new invocation must observe the stop.
        db.execute("BEGIN IMMEDIATE")
        _, snapshot = admission(db, order_id)
        if snapshot["status"] != "quoted" or snapshot["guard"]["decision"] != "approved":
            raise ValueError("admission was not approved")
        db.execute(STOP_SCHEMA)
        db.execute("""
            INSERT INTO local_tool_stops(order_id,mission_id,owner_uid,stopped_unix_s)
            VALUES(?,?,?,?) ON CONFLICT(order_id) DO NOTHING
        """, (order_id, snapshot["mission_id"], os.geteuid(), int(time.time())))
        row = db.execute("SELECT * FROM local_tool_stops WHERE order_id=?", (order_id,)).fetchone()
        if row["mission_id"] != snapshot["mission_id"]:
            raise ValueError("inconsistent mission ID")
        return dict(row)


def run(db, order_id, document_id, tool):
    if not all(ID.fullmatch(v) for v in (order_id, document_id, tool)):
        raise ValueError("IDs and tool names must be 1–64 ASCII letters, digits, hyphens or underscores")
    with db:
        db.execute("BEGIN IMMEDIATE")
        order, snapshot = admission(db, order_id)
        db.execute(SCHEMA)
        db.execute(STOP_SCHEMA)
        if db.execute("SELECT 1 FROM local_tool_stops WHERE order_id=?", (order_id,)).fetchone():
            status, reason, count = "denied", "owner_stopped_tools", None
        else:
            previous = db.execute("""
                SELECT * FROM local_tool_events WHERE order_id=? AND document_id=? AND tool=?
                AND owner_uid=? AND status='completed' LIMIT 1
            """, (order_id, document_id, tool, os.geteuid())).fetchone()
            if previous is not None:
                return dict(previous)
            status, reason, count = evaluate(snapshot, order, document_id, tool)
        event = db.execute("""
            INSERT INTO local_tool_events
            (order_id, mission_id, document_id, tool, owner_uid, at_unix_s, status, reason, byte_count)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (order_id, snapshot["mission_id"], document_id, tool, os.geteuid(),
              int(time.time()), status, reason, count))
        return dict(db.execute("SELECT * FROM local_tool_events WHERE event_id=?",
                               (event.lastrowid,)).fetchone())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("order_id")
    parser.add_argument("document_id")
    parser.add_argument("tool", help=f"allowed tool: {TOOL}")
    args = parser.parse_args()
    with closing(open_owner_database(args.database)) as db:
        event = run(db, args.order_id, args.document_id, args.tool)
    print(json.dumps(event))
    return 0 if event["status"] == "completed" else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError) as exc:
        sys.exit(f"nogra-local-tool: {exc}")
