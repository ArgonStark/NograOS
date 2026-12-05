#!/usr/bin/env python3
"""Plan local, read-only Linux resource checks and keep an owner-private mission history."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import time
import unicodedata

from capacity import host_memory


MODEL_OUTPUT_TOKENS = 256
MODEL_RESPONSE_BYTES = 65536
MODEL_IO_TIMEOUT_S = 30

PROMPT = """Select only the local readings the user requests. Return one JSON object with a tasks array.
Disk space, storage and filesystem capacity all mean "disk". RAM means "memory".
Choose two readings only for an explicit request for both. Examples:
"How much storage is free?" -> {"tasks":["disk"]}
"چقدر فضای دیسک دارم؟" -> {"tasks":["disk"]}
"Show available RAM" -> {"tasks":["memory"]}
"Show both RAM and storage" -> {"tasks":["memory","disk"]}
For another computer, an unsupported request, or anything that changes the system, return {"tasks":[]}.
The tools only read this computer. They accept no arguments."""
PLAN_SCHEMA = {
    "type": "object",
    "properties": {"tasks": {"type": "array", "items": {"type": "string", "enum": ["memory", "disk"]},
                             "minItems": 0, "maxItems": 2}},
    "required": ["tasks"],
    "additionalProperties": False,
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS missions (
    id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, request TEXT NOT NULL,
    status TEXT NOT NULL, detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subtasks (
    mission_id INTEGER NOT NULL REFERENCES missions(id), position INTEGER NOT NULL,
    tool TEXT NOT NULL, reading TEXT, PRIMARY KEY (mission_id,position)
);
"""


class PlanError(ValueError):
    pass


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise PlanError("Planner returned an ambiguous response.")
        result[key] = value
    return result


def structured_payload(instructions, request, schema, name, model):
    return {"model": model, "temperature": 0, "max_tokens": MODEL_OUTPUT_TOKENS, "stream": False,
               "chat_template_kwargs": {"enable_thinking": False},
               "response_format": {"type": "json_schema", "json_schema": {"name": name, "schema": schema}},
               "messages": [{"role": "system", "content": instructions}, {"role": "user", "content": request}]}


def model_json(instructions, request, schema, name, model, port):
    payload = structured_payload(instructions, request, schema, name, model)
    try:
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=MODEL_IO_TIMEOUT_S)) as connection:
            connection.request("POST", "/v1/chat/completions", json.dumps(payload).encode(),
                         {"Content-Type": "application/json"})
            response = connection.getresponse()
            if response.status != 200:
                raise PlanError(f"Local planner returned HTTP {response.status}. Check model alias "
                                    f"{json.dumps(model, ensure_ascii=False)} on 127.0.0.1:{port}, then retry.")
            raw = response.read(MODEL_RESPONSE_BYTES + 1)
        if len(raw) > MODEL_RESPONSE_BYTES:
            raise PlanError("Planner response exceeded the size limit.")
        choice, = json.loads(raw, object_pairs_hook=unique_object)["choices"]
        if choice["finish_reason"] != "stop":
            raise PlanError("Planner returned an incomplete response.")
        proposal = json.loads(choice["message"]["content"], object_pairs_hook=unique_object)
    except PlanError:
        raise
    except (OSError, http.client.HTTPException) as exc:
        raise PlanError(f"Local planner unavailable at 127.0.0.1:{port}. "
                        f"Start your local llama.cpp server on this port with model alias "
                        f"{json.dumps(model, ensure_ascii=False)}, then retry the request.") from exc
    except (ValueError, KeyError, TypeError, RecursionError) as exc:
        raise PlanError("Planner returned an invalid response.") from exc
    return proposal


def plan(request, model, port):
    proposal = model_json(PROMPT, request, PLAN_SCHEMA, "local_plan", model, port)
    if not isinstance(proposal, dict) or set(proposal) != {"tasks"}:
        raise PlanError("Invalid plan. Expected a tasks list.")
    tasks = proposal["tasks"]
    if (not isinstance(tasks, list) or len(tasks) > 2
            or any(t not in ("memory", "disk") for t in tasks) or len(tasks) != len(set(tasks))):
        raise PlanError("Invalid plan. Only distinct memory and disk tasks are allowed.")
    return tasks


def model_status(model, port):
    endpoint = f"127.0.0.1:{port}"
    alias = json.dumps(model, ensure_ascii=False)
    try:
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as connection:
            connection.request("GET", "/v1/models")
            response = connection.getresponse()
            if response.status != 200:
                print(f"Model list at {endpoint} returned HTTP {response.status}. Check the local server, then retry.")
                return 1
            raw = response.read(65537)
        if len(raw) > 65536:
            raise ValueError
        models = json.loads(raw, object_pairs_hook=unique_object)["data"]
        if not isinstance(models, list) or not all(isinstance(item, dict) and isinstance(item.get("id"), str)
                                                   for item in models):
            raise ValueError
    except (OSError, http.client.HTTPException):
        print(f"Local planner unavailable at {endpoint}. Start your local llama.cpp server with alias {alias}, then retry.")
        return 1
    except (ValueError, KeyError, TypeError, RecursionError):
        print(f"Invalid model list at {endpoint}. Check the local llama.cpp server, then retry.")
        return 1
    if not any(item["id"] == model for item in models):
        print(f"Model alias {alias} is missing at {endpoint}. Check the local server alias or NOGRA_AGENT_MODEL.")
        return 1
    print(f"Local server at {endpoint} lists the configured model {alias}.")
    return 0


def measure(tool):
    try:
        if tool == "memory":
            total, available = host_memory(Path("/proc"))
        elif tool == "disk":
            space = shutil.disk_usage("/")
            total, available = space.total, space.free
        else:
            raise ValueError("Unknown resource")
        if not 0 <= available <= total or total <= 0:
            raise ValueError("Invalid resource measurement")
        return {"available_bytes": available, "total_bytes": total}
    except (OSError, ValueError):
        return None


def open_history(*, read_only=False, existing=False):
    base = Path(os.environ.get("XDG_STATE_HOME", ""))
    if not base.is_absolute():
        base = Path.home() / ".local/state"
    directory = base / "nograos/agent-terminal"
    if not read_only and not existing:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    entry = directory.lstat()
    if not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
        raise ValueError("Agent history directory must be private to your account.")
    path = directory / "missions.sqlite3"
    access = os.O_RDONLY if read_only else os.O_RDWR
    if not read_only and not existing:
        access |= os.O_CREAT
    fd = os.open(path, access | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        entry = os.fstat(fd)
        if not stat.S_ISREG(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
            raise ValueError("Agent history file must be private to your account.")
    finally:
        os.close(fd)
    if read_only:
        return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)
    if existing:
        db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=5)
        db.execute("PRAGMA foreign_keys=ON")
        return db
    db = sqlite3.connect(path, timeout=5)
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript(SCHEMA)
    return db


def show(db, mission_id):
    created, request, status, detail = db.execute(
        "SELECT created_at,request,status,detail FROM missions WHERE id=?", (mission_id,)).fetchone()
    when = time.strftime("%Y-%m-%d %H:%M:%S %z", time.localtime(created))
    print(f"Mission {mission_id} · {status} · {when} · {json.dumps(request, ensure_ascii=False)}")
    if detail:
        print(detail)
    for tool, encoded in db.execute("SELECT tool,reading FROM subtasks WHERE mission_id=? ORDER BY position",
                                    (mission_id,)):
        label = "Linux memory" if tool == "memory" else "Root disk (/)"
        if encoded is None:
            print(f"  {label} · measurement unavailable")
        else:
            reading = json.loads(encoded)
            free, total = reading["available_bytes"], reading["total_bytes"]
            print(f"  {label} · {free / 2**30:.2f} GiB available of {total / 2**30:.2f} GiB")


def run(db, request, model, port):
    request = request.strip()
    if not request or len(request.encode()) > 2048:
        raise ValueError("Enter a request of 1 to 2048 UTF-8 bytes.")
    created = int(time.time())
    tasks, readings = [], []
    try:
        tasks = plan(request, model, port)
    except PlanError as exc:
        status, detail = "failed", str(exc)
    else:
        if tasks:
            # One independent fixed-function worker per requested resource. Results keep plan order.
            with ThreadPoolExecutor(max_workers=len(tasks)) as workers:
                readings = list(workers.map(measure, tasks))
            successes = sum(reading is not None for reading in readings)
            if successes == len(tasks):
                status = "completed"
            elif successes:
                status = "partial"
            else:
                status = "failed"
            detail = ""
        else:
            status, detail = "unsupported", "I can check this computer's Linux memory and root disk space."
    with db:
        cursor = db.execute("INSERT INTO missions(created_at,request,status,detail) VALUES (?,?,?,?)",
                            (created, request, status, detail))
        mission_id = cursor.lastrowid
        db.executemany("INSERT INTO subtasks VALUES (?,?,?,?)", [
            (mission_id, position, tool, json.dumps(result) if result is not None else None)
            for position, (tool, result) in enumerate(zip(tasks, readings))])
    show(db, mission_id)
    return 0 if status == "completed" else 1


def history(db):
    ids = db.execute("SELECT id FROM missions ORDER BY id DESC LIMIT 20").fetchall()
    if not ids:
        print("No missions recorded.")
    for mission_id, in ids:
        show(db, mission_id)


def search_text(text):
    return unicodedata.normalize("NFC", text).casefold()


def recall(query):
    query = query.strip()
    if not query or len(query.encode()) > 2048:
        raise ValueError("Enter recall search text of 1 to 2048 UTF-8 bytes.")
    try:
        db = open_history(read_only=True)
    except FileNotFoundError:
        print("No missions recorded.")
        return
    with closing(db):
        db.create_function("search_text", 1, search_text, deterministic=True)
        db.execute("BEGIN")
        matches = db.execute("""
            SELECT m.id FROM missions m
            WHERE instr(search_text(m.request), :query) > 0
               OR instr(search_text(m.status), :query) > 0
               OR instr(search_text(m.detail), :query) > 0
               OR EXISTS (SELECT 1 FROM subtasks s WHERE s.mission_id = m.id
                          AND instr(search_text(s.tool), :query) > 0)
            ORDER BY m.id DESC LIMIT 20
        """, {"query": search_text(query)}).fetchall()
        if not matches:
            if db.execute("SELECT 1 FROM missions LIMIT 1").fetchone():
                print("No matching missions.")
            else:
                print("No missions recorded.")
        for mission_id, in matches:
            show(db, mission_id)


def command(action, text, model, port):
    if action == "recall":
        recall(text)
    elif action in ("run", "status"):
        if port is None:
            try:
                port = int(os.environ.get("NOGRA_AGENT_MODEL_PORT", "8080"))
            except ValueError:
                raise ValueError("NOGRA_AGENT_MODEL_PORT must be between 1 and 65535.") from None
            if not 1 <= port <= 65535:
                raise ValueError("NOGRA_AGENT_MODEL_PORT must be between 1 and 65535.")
        if action == "status":
            return model_status(model, port)
        with closing(open_history()) as db:
            return run(db, text, model, port)
    else:
        with closing(open_history()) as db:
            history(db)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default=os.environ.get("NOGRA_AGENT_MODEL", "nogra-local"),
                        help="local llama.cpp alias (default: NOGRA_AGENT_MODEL or nogra-local)")
    parser.add_argument("--model-port", type=int,
                        help="loopback llama.cpp port (default: NOGRA_AGENT_MODEL_PORT or 8080)")
    actions = parser.add_subparsers(dest="action")
    actions.add_parser("run").add_argument("request")
    actions.add_parser("status", help="check whether the local server lists the configured model")
    actions.add_parser("history", help="show the 20 most recent missions")
    actions.add_parser("recall", help="find up to 20 matching saved missions, newest first").add_argument(
        "query", nargs="+", help="literal text to find")
    args = parser.parse_args()
    if args.model_port is not None and not 1 <= args.model_port <= 65535:
        parser.error("model port must be between 1 and 65535")
    os.umask(0o077)
    if args.action:
        text = " ".join(args.query) if args.action == "recall" else getattr(args, "request", "")
        return command(args.action, text, args.model, args.model_port)

    print("NograOS Agent Terminal\nAsk about this computer's RAM or root disk space. "
          "/mission GOAL delegates a supervised mission. /status checks the local model. "
          "/history lists missions. /recall QUERY searches them. /quit exits.")
    while True:
        try:
            request = input("nogra> ").strip()
        except EOFError:
            break
        if request == "/quit":
            break
        if not request:
            continue
        parts = request.split(maxsplit=1)
        if parts[0] == "/mission":
            from mission_rpc import cli
            try:
                cli(["run", parts[1] if len(parts) == 2 else ""])
            except (OSError, ValueError) as exc:
                print(exc, file=sys.stderr)
            continue
        if parts[0] == "/recall":
            action, text = "recall", parts[1] if len(parts) == 2 else ""
        elif request in ("/history", "/status"):
            action, text = request[1:], ""
        else:
            action, text = "run", request
        try:
            command(action, text, args.model, args.model_port)
        except ValueError as exc:
            print(exc, file=sys.stderr)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, sqlite3.Error) as exc:
        sys.exit(str(exc))
