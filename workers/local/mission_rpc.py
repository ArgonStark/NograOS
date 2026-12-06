#!/usr/bin/env python3
"""NograOS user mission client and systemd socket-activated RPC handler."""
import argparse
import json
import os
from pathlib import Path
import socket
import sqlite3
import stat
import sys

import capability_grants
import supervisor
from agent_terminal import unique_object


REQUEST_LIMIT = 65536
RESPONSE_LIMIT = 4 * 1024 * 1024
RESUME_RPC_TIMEOUT_S = 375


def read_message(stream, limit):
    raw = stream.readline(limit + 1)
    if len(raw) > limit or not raw.endswith(b"\n"):
        raise ValueError("Invalid RPC frame length.")
    return json.loads(raw, object_pairs_hook=unique_object)


def serve(reader, writer):
    try:
        result = supervisor.dispatch(read_message(reader, REQUEST_LIMIT))
        response = {"result": result}
    except (OSError, ValueError, sqlite3.Error, RecursionError) as exc:
        response = {"error": str(exc)}
    writer.write(json.dumps(response, ensure_ascii=False).encode() + b"\n")
    writer.flush()


def call(method, **params):
    root = os.environ.get("XDG_RUNTIME_DIR")
    if not root or not Path(root).is_absolute():
        raise ValueError("No user runtime directory. Start a login session.")
    with socket.socket(socket.AF_UNIX) as sock:
        lengthy = {"resume", "workspace.suggest", "workspace.fix.resume", "sentinel.tick", "collaboration.local"}
        sock.settimeout(RESUME_RPC_TIMEOUT_S if method in lengthy else 160)
        sock.connect(str(Path(root) / "nogra-supervisor.sock"))
        with sock.makefile("rwb") as stream:
            stream.write(json.dumps({"version":1,"method":method, **params}, ensure_ascii=False).encode()+b"\n")
            stream.flush()
            reply = read_message(stream, RESPONSE_LIMIT)
    if "error" in reply:
        raise ValueError(reply["error"])
    return reply["result"]


def read_attachment(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Choose a regular text file.")
        raw = stream.read(8193)
    return supervisor.bounded_text(raw.decode("utf-8"), 8192)


def cli(argv=None):
    parser = argparse.ArgumentParser(description="Manage local, permission-scoped NograOS missions.")
    actions = parser.add_subparsers(dest="action", required=True)
    for name in ("run", "create"):
        sub = actions.add_parser(name)
        sub.add_argument("goal")
        sub.add_argument("--file", help="Grant this mission a local snapshot of one UTF-8 document (8 KiB)")
        sub.add_argument("--allow-tool", action="append", choices=tuple(supervisor.ROLES),
                         help="Grant only the named tools (repeat for each tool); summary requires --file")
        sub.add_argument("--memory-scope", choices=("private", "task"), help="Make this checkpoint searchable in its task scope")
        sub.add_argument("--lifetime", type=int, default=900)
    actions.add_parser("list")
    actions.add_parser("discover-service", help="send your explicit query to the public HOL registry").add_argument("query")
    actions.add_parser("search-wikipedia", help="send your explicit query to English Wikipedia").add_argument("query")
    actions.add_parser("tools", help="list available local tools")
    actions.add_parser("workspace-inspect", help="inspect project markers in a workspace").add_argument(
        "directory", type=Path)
    actions.add_parser("workspace-test", help="run the fixed unittest target in an isolated temporary project").add_argument(
        "directory", type=Path)
    fix = actions.add_parser("workspace-fix", help="inspect and propose a fix to a temporary Python project")
    fix.add_argument("directory", type=Path)
    fix.add_argument("filename")
    fix.add_argument("goal")
    fix.add_argument("--lifetime", type=int, default=900)
    actions.add_parser("workspace-fix-get", help="read a saved coding mission report").add_argument("mission_id", type=int)
    advance = actions.add_parser("workspace-fix-resume", help="retry preparation or test an approved disposable copy")
    advance.add_argument("mission_id", type=int)
    advance.add_argument("--approve", help="SHA-256 of the reviewed proposal")
    suggest = actions.add_parser("workspace-suggest", help="generate a local model diff for one Python source")
    suggest.add_argument("directory", type=Path)
    suggest.add_argument("filename")
    suggest.add_argument("goal")
    actions.add_parser("recall").add_argument("query")
    configure = actions.add_parser("configure-model", help="save a verified existing GGUF and loopback endpoint for your user service")
    configure.add_argument("gguf")
    configure.add_argument("--alias", default="nogra-local")
    configure.add_argument("--port", type=int, default=8080)
    configure.add_argument("--context", choices=supervisor.model_context.CONTEXT_CHOICES, default="auto",
                           help="pin a measured context on the selected localhost port")
    search = actions.add_parser("memory-search", help="find checkpoints in owner-authorized memory")
    search.add_argument("query")
    search.add_argument("--scope", choices=("owner", "private", "task"), default="owner")
    search.add_argument("--mission-id", type=int, help="Required for a task-scoped query")
    forget = actions.add_parser("memory-forget", help="Clear the saved content of one finished checkpoint")
    forget.add_argument("source", choices=("supervisor", "agent_terminal"))
    forget.add_argument("mission_id", type=int)
    readiness = actions.add_parser("model-status", help="check the configured measured loopback profile")
    readiness.add_argument("--output-tokens", type=int, default=supervisor.terminal.MODEL_OUTPUT_TOKENS)
    readiness.add_argument("--context", choices=supervisor.model_context.CONTEXT_CHOICES,
                           help="check this context instead of the saved preference")
    readiness.add_argument("--prompt-tokens", type=int, help="check a measured prompt token count")
    actions.add_parser("mission-budget", help="read the latest plan and summary token budgets").add_argument("mission_id", type=int)
    events = actions.add_parser("timeline", help="read recorded mission transitions")
    events.add_argument("mission_id", type=int)
    events.add_argument("--after", type=int, default=0, help="return events after this sequence number")
    for name in ("get", "resume", "cancel"):
        actions.add_parser(name).add_argument("mission_id", type=int)
    actions.add_parser("sentinel-arm", help="run an existing mission once when its Linux model resources are idle").add_argument("mission_id", type=int)
    actions.add_parser("sentinel-status", help="read the one-shot trigger for an existing mission").add_argument("mission_id", type=int)
    actions.add_parser("sentinel-tick", help=argparse.SUPPRESS)
    grant = actions.add_parser("grant-create", help="grant a named capability profile with typed ceilings")
    grant.add_argument("profile", choices=tuple(capability_grants.PROFILES))
    grant.add_argument("--action-name", action="append", choices=tuple(capability_grants.ACTIONS),
                       help="approve only these profile actions (repeatable)")
    grant.add_argument("--root", type=Path, help="workspace root for workspace/lab actions")
    grant.add_argument("--max-calls", type=int, default=8)
    grant.add_argument("--quote-ceiling", default="0", help="tinybar ceiling for economic.quote")
    grant.add_argument("--lifetime", type=int, default=900)
    for name in ("grant-get", "grant-revoke"):
        actions.add_parser(name).add_argument("grant_id", type=int)
    gtl = actions.add_parser("grant-timeline")
    gtl.add_argument("grant_id", type=int)
    gtl.add_argument("--after", type=int, default=0)
    grun = actions.add_parser("grant-run", help="run JSON steps; each child is checked against the grant")
    grun.add_argument("grant_id", type=int)
    grun.add_argument("plan", help="JSON step array, or - to read the plan from standard input")
    args = parser.parse_args(argv)
    if args.action.startswith("grant-"):
        if args.action == "grant-run" and args.plan == "-":
            args.plan = sys.stdin.buffer.read(capability_grants.MAX_PLAN_BYTES + 1).decode("utf-8")
        result = capability_grants.cli_dispatch(args.action, args, call)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        if args.action == "grant-run":
            return int(any(c["status"] != "completed" for c in result["children"]))
        return 0
    elif args.action in {"create", "run"}:
        document = read_attachment(args.file) if args.file else None
        params = {"goal": args.goal, "document": document, "lifetime": args.lifetime}
        if args.memory_scope is not None:
            params["memory_scope"] = args.memory_scope
        if args.allow_tool is not None:
            params["allow_tools"] = args.allow_tool
        result = call("create", **params)
        if args.action == "run":
            print(f"Mission {result['mission_id']} created.", file=sys.stderr, flush=True)
            result = call("resume", mission_id=result["mission_id"])
    elif args.action == "configure-model":
        result = supervisor.model_context.save_configuration(args.gguf, args.alias, args.port, context=args.context)
    elif args.action == "model-status":
        params = {"output_tokens": args.output_tokens}
        if args.context is not None:
            params["context"] = args.context
        if args.prompt_tokens is not None:
            params["prompt_tokens"] = args.prompt_tokens
        result = call("model.status", **params)
    elif args.action == "memory-forget":
        result = call("memory.forget", source=args.source, mission_id=args.mission_id)
    elif args.action == "memory-search":
        params = {"mission_id":args.mission_id} if args.mission_id is not None else {}
        result = call("memory.search", query=args.query, scope=args.scope, **params)
    elif args.action == "mission-budget":
        result = call("mission.budget", mission_id=args.mission_id)
    elif args.action == "timeline":
        result = call("timeline", mission_id=args.mission_id, after=args.after)
    elif args.action in {"sentinel-arm", "sentinel-status"}:
        result = call(args.action.replace("-", "."), mission_id=args.mission_id)
    elif args.action == "sentinel-tick":
        result = call("sentinel.tick")
    elif args.action == "recall":
        result = call("recall", query=args.query)
    elif args.action == "list":
        result = call("list")
    elif args.action == "discover-service":
        result = call("service.discover", query=args.query)
    elif args.action == "search-wikipedia":
        result = call("research.wikipedia", query=args.query)
    elif args.action == "tools":
        result = call("tools.list")
    elif args.action == "workspace-fix":
        result = call("workspace.fix.create", path=str(args.directory.absolute()), filename=args.filename,
                      goal=args.goal, lifetime=args.lifetime)
        print(f"Mission {result['mission_id']} created.", file=sys.stderr, flush=True)
        result = call("workspace.fix.resume", mission_id=result["mission_id"])
    elif args.action == "workspace-fix-get":
        result = call("workspace.fix.get", mission_id=args.mission_id)
    elif args.action == "workspace-fix-resume":
        params = {"approve": args.approve} if args.approve is not None else {}
        result = call("workspace.fix.resume", mission_id=args.mission_id, **params)
    elif args.action == "workspace-suggest":
        result = call("workspace.suggest", path=str(args.directory.absolute()), filename=args.filename, goal=args.goal)
    elif args.action in {"workspace-inspect", "workspace-test"}:
        method = "workspace.test" if args.action == "workspace-test" else "workspace.inspect"
        result = call(method, path=str(args.directory.absolute()))
    else:
        result = call(args.action, mission_id=args.mission_id)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if args.action == "model-status":
        return int(result["status"] != "ready")
    if args.action in {"discover-service", "search-wikipedia"}:
        return int(result["status"] == "unavailable")
    if args.action == "workspace-test":
        return result["exit"]
    if args.action in {"workspace-fix", "workspace-fix-resume"}:
        return int(result["status"] not in {"awaiting_approval", "completed"})
    return int(args.action in {"run", "resume"} and result["status"] != "completed")


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:] == ["--serve"]:
        serve(sys.stdin.buffer, sys.stdout.buffer)
    else:
        try:
            sys.exit(cli())
        except (OSError, ValueError, sqlite3.Error, RecursionError) as exc:
            sys.exit(str(exc))
