#!/usr/bin/env python3
"""Create a small admissions database for the Mission Control runtime smoke test.

Usage: seed-runtime-db.py <repository root> <database file>

The database file must not exist yet: it is created exclusively, and an existing
path is refused with an error and left exactly as it was.

It holds one delivered order (smoke-delivered, with the contract's sample result)
and one queued order (smoke-queued). Every value is made up. The delivery tables
come from runtime/delivery.py so they cannot drift from the runtime. That file is
read as text, not imported, so this also runs where `fcntl` does not exist.
"""
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

DELIVERED = "smoke-delivered"
QUEUED = "smoke-queued"
NOW = 1796322775


def main(root: Path, database: Path) -> None:
    source = (root / "runtime" / "delivery.py").read_text(encoding="utf-8")
    found = re.search(r'^SCHEMA = """(.*?)"""', source, re.S | re.M)
    if not found:
        raise SystemExit("Could not find SCHEMA in runtime/delivery.py")
    app = root / "apps" / "mission-control"
    quoted = json.loads((app / "fixtures" / "quoted.json").read_text(encoding="utf-8"))
    request = json.loads((root / "contracts" / "examples" / "order.json").read_text(encoding="utf-8"))
    result = json.loads((root / "contracts" / "examples" / "result.json").read_text(encoding="utf-8"))

    # O_EXCL fails if the path exists, even as a dangling link, so nothing that is
    # already there can be replaced or deleted. An empty file is a valid new database.
    try:
        os.close(os.open(database, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    except FileExistsError:
        raise SystemExit(f"Refusing to overwrite an existing path: {database}") from None
    except OSError as exc:
        raise SystemExit(f"Cannot create {database}: {exc.strerror}") from None
    db = sqlite3.connect(database)
    with db:
        db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT)")
        db.executescript(found.group(1))
        for order_id in (DELIVERED, QUEUED):
            snapshot = {**quoted, "order_id": order_id, "mission_id": f"mission-{order_id}"}
            db.execute(
                "INSERT INTO admissions VALUES (?,?,?)",
                (order_id, json.dumps({**request, "order_id": order_id}), json.dumps(snapshot)),
            )
        done = {**result, "order_id": DELIVERED}
        db.execute(
            "INSERT INTO deliveries(order_id,state,queued_s,started_s,ended_s,worker,result_json) "
            "VALUES (?,?,?,?,?,?,?)",
            (DELIVERED, "delivered", NOW, NOW + 1, NOW + 4, "smoke-worker", json.dumps(done)),
        )
        for position, row in enumerate(done["rows"]):
            db.execute(
                "INSERT INTO delivery_rows VALUES (?,?,?,?)", (DELIVERED, position, json.dumps(row), 1200)
            )
        db.execute("INSERT INTO deliveries(order_id,state,queued_s) VALUES (?,?,?)", (QUEUED, "queued", NOW))
    db.close()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(Path(sys.argv[1]), Path(sys.argv[2]))
