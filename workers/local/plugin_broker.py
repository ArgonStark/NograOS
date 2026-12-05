#!/usr/bin/env python3
"""Owner-reviewed NograOS plugin manifests bound to pinned local read/analysis adapters.

A manifest can only name known built-in adapters. It cannot add code, commands, imports or network
destinations. Owner grants bind plugin ID, version, manifest digest, handler and role and expire or are
revoked. A changed manifest (any version or byte change) has a new digest and needs a fresh grant.
"""
import argparse
from contextlib import closing
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time

MANIFEST_SCHEMA = 1
MANIFEST_BYTES = 16384
MAX_LIFETIME_S = 30 * 86400
ID_RE = re.compile(r"^[a-z][a-z0-9.-]{0,63}$")
ROLE_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
# Data classes a local adapter may read. Private owner secrets and credentials are never accepted.
ACCEPTED_CLASSES = ("owner_document", "public")
REFUSED_CLASSES = ("owner_private", "credential")


class PluginDenied(ValueError):
    """The manifest, grant, role or data boundary does not allow this call."""


def _boundary():
    return {"destination": "device", "accepts": list(ACCEPTED_CLASSES), "sent_fields": []}


def _check_text(value, limit):
    if not isinstance(value, str) or "\x00" in value or len(value.encode()) > limit:
        raise PluginDenied(f"Expected UTF-8 text up to {limit} bytes.")
    return value


def dataset_stats(fields, limits):
    text = _check_text(fields["text"], limits["input_bytes"])
    try:
        rows = json.loads(text)
    except (json.JSONDecodeError, RecursionError):
        raise PluginDenied("Dataset is not valid JSON.") from None
    if not isinstance(rows, list) or len(rows) > limits["rows"] or any(not isinstance(r, dict) for r in rows):
        raise PluginDenied("Expected a bounded JSON array of objects.")
    columns = {}
    for row in rows:
        for key, value in row.items():
            if key not in columns:
                if len(columns) >= limits["columns"]:
                    raise PluginDenied("Too many columns.")
                columns[key] = {"present": 0, "numeric": 0, "min": None, "max": None, "sum": 0.0}
            col = columns[key]
            col["present"] += 1
            if type(value) in (int, float) and -1e100 <= value <= 1e100 and math.isfinite(value):
                col["numeric"] += 1
                col["min"] = value if col["min"] is None else min(col["min"], value)
                col["max"] = value if col["max"] is None else max(col["max"], value)
                col["sum"] += value
    stats = [{"column": key[:128], "present": c["present"], "numeric": c["numeric"], "min": c["min"],
              "max": c["max"], "mean": c["sum"] / c["numeric"] if c["numeric"] else None}
             for key, c in sorted(columns.items())]
    return {"rows": len(rows), "columns": stats}


def text_outline(fields, limits):
    text = _check_text(fields["text"], limits["input_bytes"])
    outline = []
    for number, line in enumerate(text.splitlines(), 1):
        match = re.match(r"^(#{1,6})\s+(\S.*)$", line)
        if match:
            if len(outline) >= limits["headings"]:
                break
            outline.append({"level": len(match.group(1)), "title": match.group(2).strip()[:200], "line": number})
    return {"lines": len(text.splitlines()), "headings": outline}


# Pinned, owner-reviewable adapters: (reviewed descriptor, handler, maximum limits).
ADAPTERS = {
    "json.dataset_stats": ({"effect": "analysis", "input_fields": {"text": "string"},
                            "output_fields": {"rows": "integer", "columns": "object[]"}, "data_boundary": _boundary()},
                           dataset_stats, {"input_bytes": 262144, "rows": 10000, "columns": 64, "wall_timeout_s": 5}),
    "text.outline": ({"effect": "read", "input_fields": {"text": "string"},
                      "output_fields": {"lines": "integer", "headings": "object[]"}, "data_boundary": _boundary()},
                     text_outline, {"input_bytes": 262144, "headings": 500, "wall_timeout_s": 5}),
}
ADAPTER_VERSION = 1


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(manifest):
    return hashlib.sha256(canonical(manifest).encode()).hexdigest()


def validate_manifest(manifest):
    """Return {handler: capability} after checking it fits the pinned adapters exactly."""
    if not isinstance(manifest, dict) or set(manifest) != {"schema", "id", "version", "name", "capabilities"}:
        raise PluginDenied("Manifest fields must be schema, id, version, name and capabilities.")
    if type(manifest["schema"]) is not int or manifest["schema"] != MANIFEST_SCHEMA:
        raise PluginDenied("Unsupported manifest schema.")
    if not isinstance(manifest["id"], str) or not ID_RE.fullmatch(manifest["id"]):
        raise PluginDenied("Invalid plugin ID.")
    if type(manifest["version"]) is not int or not 1 <= manifest["version"] < 2**31:
        raise PluginDenied("Invalid plugin version.")
    _check_text(manifest["name"], 128)
    caps = manifest["capabilities"]
    if not isinstance(caps, list) or not 1 <= len(caps) <= len(ADAPTERS):
        raise PluginDenied("Expected a bounded capability list.")
    found = {}
    for cap in caps:
        keys = {"handler", "adapter_version", "role", "effect", "input_fields", "output_fields", "limits", "data_boundary"}
        if not isinstance(cap, dict) or set(cap) != keys:
            raise PluginDenied("Invalid capability fields.")
        handler = cap["handler"]
        if not isinstance(handler, str) or handler not in ADAPTERS or handler in found:
            raise PluginDenied("Unknown or duplicate adapter.")
        if type(cap["adapter_version"]) is not int or cap["adapter_version"] != ADAPTER_VERSION:
            raise PluginDenied("Unsupported adapter version.")
        reviewed, _, maximum = ADAPTERS[handler]
        for key, expected in reviewed.items():
            if cap[key] != expected:
                raise PluginDenied(f"Capability {key} differs from the reviewed adapter.")
        if not isinstance(cap["role"], str) or not ROLE_RE.fullmatch(cap["role"]):
            raise PluginDenied("Invalid role.")
        limits = cap["limits"]
        if not isinstance(limits, dict) or set(limits) != set(maximum) or any(
                type(v) is not int or not 1 <= v <= maximum[k] for k, v in limits.items()):
            raise PluginDenied("Limits must be integers within the adapter maximum.")
        found[handler] = cap
    return found


def state_path():
    base = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local/state")
    if not Path(base).is_absolute():
        raise ValueError("State directory must be absolute.")
    return Path(base) / "nograos" / "plugin-broker" / "grants.sqlite3"


SCHEMA = """
CREATE TABLE IF NOT EXISTS plugin_grants (
 id INTEGER PRIMARY KEY, plugin TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL,
 handler TEXT NOT NULL, role TEXT NOT NULL, capability TEXT NOT NULL, granted INTEGER NOT NULL,
 expires INTEGER NOT NULL, revoked INTEGER
);
CREATE INDEX IF NOT EXISTS plugin_grants_binding ON plugin_grants(plugin, version, digest, handler, role);
"""


def open_db(path=None):
    path = Path(path) if path else state_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = path.parent.lstat()
    if not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.getuid() or directory.st_mode & 0o077:
        raise PluginDenied("Grant store directory must be private to the owner.")
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
    finally:
        os.close(fd)
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077 or not stat.S_ISREG(info.st_mode):
        raise PluginDenied("Grant store must be a private owner file.")
    db = sqlite3.connect(path, isolation_level=None)
    db.executescript(SCHEMA)
    return db


def grant(db, manifest, handler, role, lifetime):
    caps = validate_manifest(manifest)
    cap = caps.get(handler)
    if cap is None:
        raise PluginDenied("Manifest does not expose this handler.")
    if role != cap["role"]:
        raise PluginDenied("Role does not match the reviewed capability.")
    if type(lifetime) is not int or not 1 <= lifetime <= MAX_LIFETIME_S:
        raise PluginDenied(f"Lifetime must be 1..{MAX_LIFETIME_S} seconds.")
    now = int(time.time())
    with db:
        db.execute("BEGIN IMMEDIATE")
        cursor = db.execute("INSERT INTO plugin_grants(plugin,version,digest,handler,role,capability,granted,expires) "
                            "VALUES(?,?,?,?,?,?,?,?)", (manifest["id"], manifest["version"], digest(manifest),
                                                        handler, role, canonical(cap), now, now + lifetime))
    return describe(db, cursor.lastrowid)


def describe(db, grant_id):
    row = db.execute("SELECT id,plugin,version,digest,handler,role,granted,expires,revoked FROM plugin_grants "
                     "WHERE id=?", (grant_id,)).fetchone()
    if not row:
        raise PluginDenied("Unknown grant.")
    keys = ("grant_id", "plugin", "version", "digest", "handler", "role", "granted_at", "expires_at", "revoked_at")
    return dict(zip(keys, row))


def list_grants(db):
    return [describe(db, r[0]) for r in db.execute("SELECT id FROM plugin_grants ORDER BY id").fetchall()]


def revoke(db, grant_id):
    if type(grant_id) is not int:
        raise PluginDenied("Invalid grant ID.")
    with db:
        db.execute("UPDATE plugin_grants SET revoked=? WHERE id=? AND revoked IS NULL", (int(time.time()), grant_id))
    return describe(db, grant_id)


def authorize(db, manifest, handler, role, data_class):
    caps = validate_manifest(manifest)
    cap = caps.get(handler)
    if cap is None:
        raise PluginDenied("Manifest does not expose this handler.")
    if role != cap["role"]:
        raise PluginDenied("Wrong role for this capability.")
    if data_class in REFUSED_CLASSES or data_class not in cap["data_boundary"]["accepts"]:
        raise PluginDenied("Input data class is outside this capability's data boundary.")
    row = db.execute("SELECT capability FROM plugin_grants WHERE plugin=? AND version=? AND digest=? AND handler=? "
                     "AND role=? AND revoked IS NULL AND expires>? ORDER BY id DESC LIMIT 1",
                     (manifest["id"], manifest["version"], digest(manifest), handler, role, int(time.time()))).fetchone()
    if row is None or row[0] != canonical(cap):
        raise PluginDenied("No active owner grant for this plugin version, digest, handler and role.")
    return cap


def invoke(db, manifest, handler, role, inputs, data_class):
    cap = authorize(db, manifest, handler, role, data_class)
    schema = cap["input_fields"]
    if not isinstance(inputs, dict) or inputs.keys() != schema.keys() or any(
            schema[k] != "string" or not isinstance(v, str) for k, v in inputs.items()):
        raise PluginDenied("Inputs do not match the reviewed fields.")
    started = time.monotonic()
    result = ADAPTERS[handler][1](inputs, cap["limits"])
    if time.monotonic() - started > cap["limits"]["wall_timeout_s"]:
        raise PluginDenied("Adapter exceeded its wall time limit.")
    if result.keys() != cap["output_fields"].keys():
        raise PluginDenied("Adapter output does not match the reviewed fields.")
    return {"plugin": manifest["id"], "version": manifest["version"], "handler": handler, "result": result}


def read_file(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Choose a regular file.")
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError(f"File exceeds {limit} bytes.")
    return raw.decode("utf-8")


def load_manifest(path):
    def unique(pairs):
        if len({k for k, _ in pairs}) != len(pairs):
            raise ValueError("Duplicate manifest key.")
        return dict(pairs)
    return json.loads(read_file(path, MANIFEST_BYTES), object_pairs_hook=unique)


def cli(argv=None):
    parser = argparse.ArgumentParser(description="Review and grant pinned local NograOS plugin capabilities.")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("review", help="validate a manifest and print its digest").add_argument("manifest")
    give = actions.add_parser("grant", help="grant one reviewed handler to a role")
    give.add_argument("manifest")
    give.add_argument("handler", choices=tuple(ADAPTERS))
    give.add_argument("--role", required=True)
    give.add_argument("--lifetime", type=int, default=86400)
    give.add_argument("--digest", required=True, help="SHA-256 printed by review")
    actions.add_parser("revoke").add_argument("grant_id", type=int)
    actions.add_parser("list")
    run = actions.add_parser("run", help="call a granted handler on one local file")
    run.add_argument("manifest")
    run.add_argument("handler", choices=tuple(ADAPTERS))
    run.add_argument("--role", required=True)
    run.add_argument("--input", required=True)
    run.add_argument("--data-class", choices=ACCEPTED_CLASSES + REFUSED_CLASSES, default="owner_document")
    args = parser.parse_args(argv)
    if args.action == "review":
        manifest = load_manifest(args.manifest)
        caps = validate_manifest(manifest)
        result = {"plugin": manifest["id"], "version": manifest["version"], "digest": digest(manifest),
                  "capabilities": list(caps.values())}
    else:
        with closing(open_db()) as db:
            if args.action == "grant":
                manifest = load_manifest(args.manifest)
                if args.digest != digest(manifest):
                    raise PluginDenied("Manifest changed since review.")
                result = grant(db, manifest, args.handler, args.role, args.lifetime)
            elif args.action == "revoke":
                result = revoke(db, args.grant_id)
            elif args.action == "list":
                result = list_grants(db)
            else:
                manifest = load_manifest(args.manifest)
                cap = authorize(db, manifest, args.handler, args.role, args.data_class)
                text = read_file(args.input, cap["limits"]["input_bytes"])
                result = invoke(db, manifest, args.handler, args.role, {"text": text}, args.data_class)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(cli())
    except (OSError, ValueError, sqlite3.Error) as exc:
        sys.exit(str(exc))
