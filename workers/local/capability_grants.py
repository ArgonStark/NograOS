"""Owner-granted capability profiles for supervisor missions and their child agents.

Enforcement is independent of any model: every child step is re-checked against
the stored grant (actions, typed ceilings, expiry, revocation) immediately before
it reaches an existing typed tool. Only authored actions with authored parameter
fields are executable. There is no shell and no free-form network access.
"""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import time

from agent_terminal import unique_object

# Authored action table: action -> (existing RPC method, allowed JSON fields, class)
ACTIONS = {
    "workspace.read": ("workspace.inspect", {"path"}, "workspace"),
    "lab.test": ("workspace.test", {"path"}, "workspace"),
    "lab.suggest": ("workspace.suggest", {"path", "filename", "goal"}, "workspace"),
    "public.discover": ("service.discover", {"query"}, "public"),
    "public.wikipedia": ("research.wikipedia", {"query"}, "public"),
    "inference.status": ("model.status", set(), "inference"),
    "economic.quote": (None, {"prompt", "max_amount_atomic"}, "economic"),
}
PROFILES = {
    "lab-coder": ("workspace.read", "lab.test", "lab.suggest", "inference.status"),
    "researcher": ("workspace.read", "public.discover", "public.wikipedia", "inference.status"),
    "market-scout": ("public.discover", "inference.status", "economic.quote"),
}
TINYBAR = re.compile(r"0|[1-9][0-9]{0,18}")
MAX_SQLITE_INT = (2 ** 63) - 1
MAX_PLAN_BYTES = 64 * 1024
MAX_LIFETIME_S = 86400
SCHEMA = """
CREATE TABLE IF NOT EXISTS grants(
  id INTEGER PRIMARY KEY, profile TEXT NOT NULL, actions TEXT NOT NULL, root TEXT,
  max_calls INTEGER NOT NULL, quote_ceiling TEXT NOT NULL, expires_at INTEGER NOT NULL,
  revoked_at INTEGER, calls INTEGER NOT NULL DEFAULT 0, children INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS grant_events(
  seq INTEGER PRIMARY KEY, grant_id INTEGER NOT NULL, at_unix_s INTEGER NOT NULL, type TEXT NOT NULL,
  child_id TEXT, tool TEXT, reason TEXT);
"""


class GrantDenied(ValueError):
    """The owner grant does not permit this step."""


def database_path():
    base = Path(os.environ.get("XDG_STATE_HOME", ""))
    if not base.is_absolute():
        base = Path.home() / ".local/state"
    return base / "nograos/agent-terminal/grants.sqlite3"


def open_grants(path=None):
    path = Path(path or database_path())
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent = path.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError("The grant database directory must be private to your account.")
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
    finally:
        os.close(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("The grant database must be private to your account.")
    db = sqlite3.connect(path, timeout=5)
    db.row_factory = sqlite3.Row
    try:
        db.executescript(SCHEMA)
    except sqlite3.Error:
        db.close()
        raise
    return db


def _event(db, grant_id, kind, child=None, tool=None, reason=None, clock=time.time):
    db.execute("INSERT INTO grant_events(grant_id,at_unix_s,type,child_id,tool,reason) VALUES(?,?,?,?,?,?)",
               (grant_id, int(clock()), kind, child, tool, reason))


def create(profile, *, actions=None, root=None, max_calls=8, quote_ceiling="0", lifetime=900,
           db=None, clock=time.time):
    if not isinstance(profile, str) or profile not in PROFILES:
        raise GrantDenied("Unknown capability profile.")
    if actions is not None and not isinstance(actions, (tuple, list)):
        raise GrantDenied("Approved actions must be a subset of the named profile.")
    chosen = list(PROFILES[profile]) if actions is None else list(actions)
    if (not chosen or any(not isinstance(action, str) for action in chosen)
            or len(set(chosen)) != len(chosen) or not set(chosen) <= set(PROFILES[profile])):
        raise GrantDenied("Approved actions must be a subset of the named profile.")
    if type(max_calls) is not int or not 1 <= max_calls <= 64:
        raise GrantDenied("max_calls must be 1-64.")
    if type(lifetime) is not int or not 60 <= lifetime <= MAX_LIFETIME_S:
        raise GrantDenied("lifetime must be 60-86400 seconds.")
    if (not isinstance(quote_ceiling, str) or not TINYBAR.fullmatch(quote_ceiling)
            or int(quote_ceiling) > MAX_SQLITE_INT):
        raise GrantDenied("quote ceiling must be whole tinybar.")
    if "economic.quote" in chosen and quote_ceiling == "0":
        raise GrantDenied("economic.quote requires a positive tinybar ceiling.")
    if any(ACTIONS[a][2] == "workspace" for a in chosen):
        if not isinstance(root, str) or "\x00" in root or not Path(root).is_absolute():
            raise GrantDenied("Workspace actions require an absolute workspace root.")
        root = Path(root).resolve(strict=True)
        if not root.is_dir():
            raise GrantDenied("Workspace root must be a directory.")
        root = str(root)
    else:
        root = None
    own = db is None
    db = db or open_grants()
    try:
        with db:
            cur = db.execute("INSERT INTO grants(profile,actions,root,max_calls,quote_ceiling,expires_at)"
                             " VALUES(?,?,?,?,?,?)", (profile, json.dumps(chosen), root, max_calls,
                                                      quote_ceiling, int(clock()) + lifetime))
            _event(db, cur.lastrowid, "created", clock=clock)
        return describe(cur.lastrowid, db=db, clock=clock)
    finally:
        if own:
            db.close()


def describe(grant_id, *, db, clock=time.time):
    if type(grant_id) is not int or not 1 <= grant_id <= MAX_SQLITE_INT:
        raise GrantDenied("Invalid grant ID.")
    row = db.execute("SELECT * FROM grants WHERE id=?", (grant_id,)).fetchone()
    if row is None:
        raise GrantDenied("Unknown grant.")
    state = "revoked" if row["revoked_at"] is not None else "expired" if clock() >= row["expires_at"] else "active"
    return {"grant_id": row["id"], "profile": row["profile"], "actions": json.loads(row["actions"]),
            "workspace_root": row["root"], "max_calls": row["max_calls"], "calls": row["calls"],
            "quote_ceiling_tinybar": row["quote_ceiling"], "expires_at": row["expires_at"], "state": state}


def revoke(grant_id, *, db, clock=time.time):
    with db:
        db.execute("BEGIN IMMEDIATE")
        describe(grant_id, db=db, clock=clock)
        changed = db.execute("UPDATE grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL",
                             (int(clock()), grant_id))
        if changed.rowcount:
            _event(db, grant_id, "revoked", reason="owner_revoked", clock=clock)
    return describe(grant_id, db=db, clock=clock)


def timeline(grant_id, after=0, *, db):
    describe(grant_id, db=db)
    if type(after) is not int or not 0 <= after <= MAX_SQLITE_INT:
        raise GrantDenied("Invalid event cursor.")
    rows = db.execute("SELECT seq,at_unix_s,type,child_id,tool,reason FROM grant_events"
                      " WHERE grant_id=? AND seq>? ORDER BY seq LIMIT 100", (grant_id, after)).fetchall()
    return {"grant_id": grant_id, "events": [dict(r) for r in rows],
            "next_after": rows[-1]["seq"] if rows else after}


def _check_params(grant, action, params):
    method, fields, kind = ACTIONS[action]
    if not isinstance(params, dict) or set(params) != fields:
        raise GrantDenied("invalid_parameters")
    for value in params.values():
        if not isinstance(value, str) or not value or "\x00" in value:
            raise GrantDenied("invalid_parameters")
        try:
            size = len(value.encode("utf-8"))
        except UnicodeError:
            raise GrantDenied("invalid_parameters") from None
        if size > 8192:
            raise GrantDenied("invalid_parameters")
    if kind == "workspace":
        if not Path(params["path"]).is_absolute():
            raise GrantDenied("invalid_parameters")
        root = Path(grant["workspace_root"])
        try:
            if root.resolve(strict=True) != root or not root.is_dir():
                raise GrantDenied("outside_workspace_root")
            target = Path(params["path"]).resolve(strict=True)
        except (OSError, RuntimeError):
            raise GrantDenied("invalid_workspace") from None
        if target != root and root not in target.parents:
            raise GrantDenied("outside_workspace_root")
        params = dict(params, path=str(target))
    if kind == "economic":
        amount = params["max_amount_atomic"]
        if not TINYBAR.fullmatch(amount) or not 0 < int(amount) <= int(grant["quote_ceiling_tinybar"]):
            raise GrantDenied("over_quote_ceiling")
    return method, params


def authorize_child(grant_id, action, params, *, db, clock=time.time):
    """Atomically re-read the grant and reserve one call for a new child agent."""
    with db:
        db.execute("BEGIN IMMEDIATE")
        grant = describe(grant_id, db=db, clock=clock)
        db.execute("UPDATE grants SET children=children+1 WHERE id=?", (grant_id,))
        child = f"{grant_id}.{db.execute('SELECT children FROM grants WHERE id=?', (grant_id,)).fetchone()[0]}"
        tool = action if isinstance(action, str) and action in ACTIONS else "unknown"
        try:
            if grant["state"] != "active":
                raise GrantDenied("owner_revoked" if grant["state"] == "revoked" else "deadline_expired")
            if tool not in grant["actions"]:
                raise GrantDenied("invalid_capability")
            if grant["calls"] >= grant["max_calls"]:
                raise GrantDenied("call_ceiling_reached")
            method, checked = _check_params(grant, action, params)
        except GrantDenied as exc:
            _event(db, grant_id, "child_denied", child, tool, str(exc), clock=clock)
            return child, None, None, str(exc)
        db.execute("UPDATE grants SET calls=calls+1 WHERE id=?", (grant_id,))
        _event(db, grant_id, "child_started", child, action, clock=clock)
    return child, method, checked, None


def run_plan(grant_id, steps, *, call, quote, db, clock=time.time):
    """Run proposed steps (possibly model-authored). Each step is authorized independently.

    `call(method, **params)` is the existing typed supervisor RPC; `quote(params)` is the
    owner's unsigned-quote entry point. Revocation between steps stops all later children.
    """
    if not isinstance(steps, list) or len(steps) > 64:
        raise GrantDenied("Plan must be a list of at most 64 steps.")
    results = []
    for step in steps:
        valid_step = isinstance(step, dict) and set(step) == {"action", "params"}
        action = step["action"] if valid_step and isinstance(step["action"], str) and step["action"] in ACTIONS else None
        params = step["params"] if valid_step else None
        child, method, checked, denial = authorize_child(grant_id, action, params, db=db, clock=clock)
        if denial:
            results.append({"child_id": child, "action": action, "status": "denied", "reason": denial})
            if denial in ("owner_revoked", "deadline_expired"):
                break
            continue
        try:
            value = quote(checked) if method is None else call(method, **checked)
            status, reason = "completed", None
        except (OSError, ValueError):
            value, status, reason = None, "failed", "execution_error"
        with db:
            _event(db, grant_id, "child_" + status, child, action, reason, clock=clock)
        results.append({"child_id": child, "action": action, "status": status, "reason": reason, "result": value})
    return {"grant": describe(grant_id, db=db, clock=clock), "children": results}


def unsigned_quote_unavailable(params):
    raise ValueError("No supplier quote entry point is configured for this session.")


def read_plan(raw):
    if len(raw.encode("utf-8")) > MAX_PLAN_BYTES:
        raise GrantDenied("Plan must be at most 64 KiB.")
    return json.loads(raw, object_pairs_hook=unique_object)


def cli_dispatch(action, args, call):
    with closing(open_grants()) as db:
        if action == "grant-create":
            return create(args.profile, actions=args.action_name, root=args.root and str(args.root.absolute()),
                          max_calls=args.max_calls, quote_ceiling=args.quote_ceiling,
                          lifetime=args.lifetime, db=db)
        if action == "grant-revoke":
            return revoke(args.grant_id, db=db)
        if action == "grant-timeline":
            return timeline(args.grant_id, args.after, db=db)
        if action == "grant-run":
            steps = read_plan(args.plan)
            return run_plan(args.grant_id, steps, call=call, quote=unsigned_quote_unavailable, db=db)
        return describe(args.grant_id, db=db)
