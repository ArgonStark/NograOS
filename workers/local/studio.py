#!/usr/bin/env python3
"""NograOS Studio: owner-managed reusable local agent profiles that start permission-scoped missions.

A profile only stores settings that the current local mission contract realizes: a mission goal,
an explicit subset of mission-scoped local tools, the measured local model and context, and the
supervisor's memory scope and lifetime. The role is a descriptive label and never grants anything.
External providers, funding, network traffic and arbitrary tool execution are out of scope.
"""
import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys
import time

from agent_terminal import unique_object

PROFILE_FIELDS = ("name", "role", "goal", "capabilities", "model", "context", "preferences", "archived")
STORED_FIELDS = (*PROFILE_FIELDS, "version", "created_at", "updated_at", "last_mission_id")
MISSION_CAPABILITIES = ("disk", "memory", "summary")
MODEL = "nogra-local"
MEASURED_CONTEXTS = (4096, 8192)
MEMORY_SCOPES = ("private", "task")
LIFETIME_RANGE = (60, 3600)
NAME = re.compile(r"[a-z][a-z0-9-]{0,31}")
MAX_PROFILES = 64
STORE_LIMIT = 1024 * 1024


class Conflict(ValueError):
    """The saved Studio state changed since the owner read it."""


def owner_call(method, **params):
    import mission_rpc

    return mission_rpc.call(method, **params)


def bounded_text(value, field, limit):
    if not isinstance(value, str) or not value.strip() or len(value.encode("utf-8")) > limit:
        raise ValueError(f"The profile {field} must be 1 to {limit} UTF-8 bytes.")
    if any(ord(ch) < 32 and ch not in "\n\t" or ord(ch) == 127 for ch in value):
        raise ValueError(f"The profile {field} contains control characters.")
    return value


def validate(profile, previous=None):
    """Return a canonical owner profile or raise for any setting the mission contract cannot realize."""
    if not isinstance(profile, dict):
        raise ValueError("A profile must be a JSON object.")
    unknown = sorted(set(profile) - set(PROFILE_FIELDS))
    if unknown:
        raise ValueError(f"Unsupported profile settings: {', '.join(unknown)}.")
    name = profile.get("name")
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise ValueError("Profile names are 1-32 lowercase letters, digits or hyphens.")
    role = bounded_text(profile.get("role"), "role", 256)
    goal = bounded_text(profile.get("goal"), "goal", 2048)
    caps = profile.get("capabilities")
    if (not isinstance(caps, list) or not caps or len(set(map(repr, caps))) != len(caps)
            or not all(isinstance(c, str) for c in caps)):
        raise ValueError("Capabilities must be a non-empty list of distinct tool names.")
    unsupported = sorted(set(caps) - set(MISSION_CAPABILITIES))
    if unsupported:
        raise ValueError(f"Unsupported mission capabilities: {', '.join(unsupported)}.")
    if profile.get("model", MODEL) != MODEL:
        raise ValueError("Only the measured local model nogra-local is supported.")
    context = profile.get("context")
    if type(context) is not int or context not in MEASURED_CONTEXTS:
        raise ValueError("The context must be a measured size: 4096 or 8192.")
    prefs = profile.get("preferences", {})
    if not isinstance(prefs, dict):
        raise ValueError("Preferences must be a JSON object.")
    unknown = sorted(set(prefs) - {"memory_scope", "lifetime"})
    if unknown:
        raise ValueError(f"Unsupported preferences: {', '.join(unknown)}.")
    if "memory_scope" in prefs and prefs["memory_scope"] not in MEMORY_SCOPES:
        raise ValueError("memory_scope must be private or task.")
    if "lifetime" in prefs and (type(prefs["lifetime"]) is not int
                                or not LIFETIME_RANGE[0] <= prefs["lifetime"] <= LIFETIME_RANGE[1]):
        raise ValueError(f"lifetime must be {LIFETIME_RANGE[0]}..{LIFETIME_RANGE[1]} seconds.")
    archived = profile.get("archived", bool(previous and previous["archived"]))
    if type(archived) is not bool:
        raise ValueError("archived must be true or false.")
    return {"name": name, "role": role, "goal": goal,
            "capabilities": [c for c in MISSION_CAPABILITIES if c in caps],
            "model": MODEL, "context": context, "preferences": dict(sorted(prefs.items())), "archived": archived}


def state_dir():
    base = Path(os.environ.get("XDG_STATE_HOME", ""))
    if not base.is_absolute():
        base = Path.home() / ".local" / "state"
    directory = base / "nograos" / "studio"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = os.lstat(directory)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("The Studio state directory must be private to this user.")
    return directory


@contextmanager
def locked():
    directory = state_dir()
    fd = os.open(directory / ".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield directory
    finally:
        os.close(fd)


def load(directory=None):
    directory = directory or state_dir()
    try:
        fd = os.open(directory / "profiles.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {"revision": 0, "profiles": {}}
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_nlink != 1):
            raise ValueError("The Studio profile store must be a private regular file.")
        raw = stream.read(STORE_LIMIT + 1)
    if len(raw) > STORE_LIMIT:
        raise ValueError("The Studio profile store is too large.")
    state = json.loads(raw, object_pairs_hook=unique_object)
    if (not isinstance(state, dict) or set(state) != {"revision", "profiles"}
            or type(state["revision"]) is not int or state["revision"] < 0
            or not isinstance(state["profiles"], dict) or len(state["profiles"]) > MAX_PROFILES):
        raise ValueError("Invalid Studio profile store.")
    for name, stored in state["profiles"].items():
        if not isinstance(stored, dict) or set(stored) != set(STORED_FIELDS):
            raise ValueError("Invalid stored Studio profile.")
        if validate({k: stored[k] for k in PROFILE_FIELDS}) != {k: stored[k] for k in PROFILE_FIELDS} or name != stored["name"]:
            raise ValueError("Invalid stored Studio profile.")
        if (type(stored["version"]) is not int or stored["version"] < 1
                or any(type(stored[k]) is not int or stored[k] < 0 for k in ("created_at", "updated_at"))):
            raise ValueError("Invalid stored Studio profile metadata.")
        mid = stored["last_mission_id"]
        if mid is not None and (type(mid) is not int or not 1 <= mid < 2**63 - 1):
            raise ValueError("Invalid stored Studio mission.")
    return state


def write(directory, state):
    tmp = directory / (".profiles-" + secrets.token_hex(12))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(json.dumps(state, ensure_ascii=False, sort_keys=True).encode())
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, directory / "profiles.json")
        dfd = os.open(directory, os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        tmp.unlink(missing_ok=True)


def save(profile, expected_revision, now=None):
    """Compare-and-swap one profile. Archived profiles stay archived unless the owner sets archived=false."""
    if type(expected_revision) is not int:
        raise ValueError("Supply the expected Studio revision.")
    with locked() as directory:
        state = load(directory)
        if state["revision"] != expected_revision:
            raise Conflict(f"Studio revision is {state['revision']}, not {expected_revision}. Reload and retry.")
        name = profile.get("name") if isinstance(profile, dict) else None
        previous = state["profiles"].get(name) if isinstance(name, str) else None
        clean = validate(profile, previous)
        if previous is None and len(state["profiles"]) >= MAX_PROFILES:
            raise ValueError("Too many Studio profiles.")
        stamp = int(time.time() if now is None else now)
        clean.update(version=previous["version"] + 1 if previous else 1,
                     created_at=previous["created_at"] if previous else stamp, updated_at=stamp,
                     last_mission_id=previous["last_mission_id"] if previous else None)
        state["profiles"][clean["name"]] = clean
        state["revision"] += 1
        write(directory, state)
        return {"revision": state["revision"], "profile": clean}


def show(name):
    profile = load()["profiles"].get(name)
    if profile is None:
        raise ValueError("No Studio profile has that name.")
    return profile


def list_profiles():
    state = load()
    return {"revision": state["revision"], "profiles": [
        {k: p[k] for k in ("name", "role", "version", "archived", "updated_at")} for p in state["profiles"].values()]}


def check_live(profile, call):
    """Recheck the owner's supported capabilities and the live measured model context."""
    tools = call("tools.list")
    if not isinstance(tools, list):
        raise ValueError("Invalid owner tool list.")
    offered = {t.get("id") for t in tools if isinstance(t, dict) and t.get("scope") == "mission"}
    missing = sorted(set(profile["capabilities"]) - offered)
    if missing:
        raise ValueError(f"The supervisor no longer offers: {', '.join(missing)}.")
    status = call("model.status", context=str(profile["context"]))
    if not isinstance(status, dict) or status.get("status") != "ready":
        reason = status.get("reason") if isinstance(status, dict) else None
        raise ValueError(f"The local model is not ready: {reason or 'unknown'}.")
    if status.get("context_tokens") != profile["context"]:
        raise ValueError("Measured context mismatch: the live model does not serve the profile context.")
    return status


def mission_request(profile, document=None, goal=None):
    if "summary" in profile["capabilities"] and document is None:
        raise ValueError("This profile grants summary; attach a UTF-8 document with --file.")
    params = {"goal": bounded_text(goal, "goal", 2048) if goal is not None else profile["goal"],
              "document": document, "lifetime": profile["preferences"].get("lifetime", 900),
              "allow_tools": list(profile["capabilities"])}
    if "memory_scope" in profile["preferences"]:
        params["memory_scope"] = profile["preferences"]["memory_scope"]
    return params


def runnable(name):
    profile = show(name)
    if profile["archived"]:
        raise ValueError("This profile is archived. Save it with archived=false to run it.")
    return profile


def checked_mission(result, mission_id, capabilities):
    if (not isinstance(result, dict) or type(result.get("mission_id")) is not int
            or result["mission_id"] != mission_id):
        raise ValueError("The supervisor returned a different mission.")
    if result.get("capabilities") != capabilities:
        raise ValueError("The supervisor returned a different tool scope.")
    return result


def preview(name, call=owner_call, document=None, goal=None):
    profile = runnable(name)
    status = check_live(profile, call)
    request = mission_request(profile, document, goal)
    request["document"] = None if document is None else f"<{len(document.encode())} bytes>"
    return {"profile": name, "version": profile["version"], "context_tokens": status["context_tokens"], "request": request}


def run(name, call=owner_call, document=None, goal=None):
    profile = runnable(name)
    request = mission_request(profile, document, goal)
    check_live(profile, call)
    with locked() as directory:
        state = load(directory)
        current = state["profiles"][name]
        if current["version"] != profile["version"]:
            raise Conflict("The profile changed during model readiness. Preview it again before running.")
        created = call("create", **request)
        mission_id = created.get("mission_id") if isinstance(created, dict) else None
        if type(mission_id) is not int or not 1 <= mission_id < 2**63 - 1:
            raise ValueError("Invalid supervisor mission ID.")
        checked_mission(created, mission_id, profile["capabilities"])
        print(f"Mission {mission_id} created.", file=sys.stderr, flush=True)
        current["last_mission_id"] = mission_id
        state["revision"] += 1
        write(directory, state)
    return checked_mission(call("resume", mission_id=mission_id), mission_id, profile["capabilities"])


def retry(name, call=owner_call):
    """Resume the recorded mission ID. The supervisor replays checkpointed children; nothing is recreated."""
    profile = runnable(name)
    mission_id = profile["last_mission_id"]
    if mission_id is None:
        raise ValueError("This profile has no recorded mission to retry.")
    mission = checked_mission(call("get", mission_id=mission_id), mission_id, profile["capabilities"])
    if mission.get("status") in {"completed", "cancelled", "unsupported"}:
        return mission
    check_live(profile, call)
    return checked_mission(call("resume", mission_id=mission_id), mission_id, profile["capabilities"])


def read_profile(path):
    if path == "-":
        raw = sys.stdin.buffer.read(65537)
    else:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("Choose a regular JSON file.")
            raw = stream.read(65537)
    if len(raw) > 65536:
        raise ValueError("The profile file is too large.")
    return json.loads(raw, object_pairs_hook=unique_object)


def cli(argv=None, call=owner_call):
    parser = argparse.ArgumentParser(description="Manage reusable local NograOS agent profiles.")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("list")
    actions.add_parser("show").add_argument("name")
    keep = actions.add_parser("save", help="save a JSON profile with compare-and-swap")
    keep.add_argument("file", help="JSON profile path or - for stdin")
    keep.add_argument("--expected-revision", type=int, required=True)
    for action in ("preview", "run"):
        sub = actions.add_parser(action)
        sub.add_argument("name")
        sub.add_argument("--file", help="UTF-8 document snapshot for summary (8 KiB)")
        sub.add_argument("--goal", help="override the profile's default goal for this mission")
    actions.add_parser("retry", help="resume the profile's recorded mission").add_argument("name")
    args = parser.parse_args(argv)
    if args.action == "list":
        result = list_profiles()
    elif args.action == "show":
        result = show(args.name)
    elif args.action == "save":
        result = save(read_profile(args.file), args.expected_revision)
    elif args.action == "retry":
        result = retry(args.name, call)
    else:
        document = None
        if args.file:
            from mission_rpc import read_attachment

            document = read_attachment(args.file)
        result = (preview if args.action == "preview" else run)(args.name, call, document, args.goal)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return int(args.action in {"run", "retry"} and result.get("status") != "completed")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(cli())
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
