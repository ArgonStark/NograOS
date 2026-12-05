"""Read and control missions through the GNOME user's private Unix socket."""
import json
import os
from pathlib import Path
import re
import socket
import stat

TIMELINE_TYPES = {"created", "started", "planned", "child_started", "child_completed", "child_failed",
                  "completed", "recovery_started", "unsupported", "failed", "cancelled",
                  "resource_deferred", "resources_available", "sentinel_armed", "sentinel_waiting",
                  "sentinel_triggered", "sentinel_stopped"}
TIMELINE_REASONS = {None, "invalid_capability", "execution_error", "owner_revoked", "deadline_expired",
                    "insufficient_cgroup_memory", "insufficient_host_memory", "model_slot_busy",
                    "model_idle", "manual_resume"}


class SupervisorUnavailable(Exception):
    """The owner session's local supervisor socket could not be reached."""


class SupervisorRejected(ValueError):
    """The supervisor returned a well-formed error response."""


class TimelineUnavailable(Exception):
    """This supervisor does not implement the mission timeline method."""


def exchange(stream, method, **params):
    from mission_rpc import REQUEST_LIMIT, RESPONSE_LIMIT, read_message

    wire = json.dumps({"version": 1, "method": method, **params}, ensure_ascii=False).encode() + b"\n"
    if len(wire) > REQUEST_LIMIT:
        raise ValueError("Mission request is too large.")
    stream.write(wire)
    stream.flush()
    response = read_message(stream, RESPONSE_LIMIT)
    if isinstance(response, dict) and set(response) == {"error"} and isinstance(response["error"], str):
        raise SupervisorRejected(response["error"])
    if not isinstance(response, dict) or set(response) != {"result"}:
        raise ValueError("Invalid supervisor response.")
    return response["result"]


def socket_request(method, **params):
    if method not in {"list", "get", "create", "resume", "cancel", "timeline", "model.status", "memory.search",
                      "mission.budget"}:
        raise ValueError("Unsupported native mission request.")
    root = os.environ.get("XDG_RUNTIME_DIR")
    if not root or not Path(root).is_absolute() or not hasattr(socket, "AF_UNIX") or not hasattr(os, "getuid"):
        raise SupervisorUnavailable("Open the viewer from the GNOME user session.")
    directory = Path(root)
    path = directory / "nogra-supervisor.sock"
    try:
        for location, check in ((directory, stat.S_ISDIR), (path, stat.S_ISSOCK)):
            info = location.lstat()
            if not check(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise SupervisorUnavailable("The supervisor socket must be private to this user.")
        timeout = 160 if method == "model.status" else 10
        if method == "resume":
            from mission_rpc import RESUME_RPC_TIMEOUT_S

            timeout = RESUME_RPC_TIMEOUT_S
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(timeout)
            connection.connect(str(path))
            with connection.makefile("rwb") as stream:
                return exchange(stream, method, **params)
    except OSError as exc:
        raise SupervisorUnavailable("The supervisor socket is unavailable. Try Refresh from the GNOME session.") from exc


def mission_id_valid(value):
    return type(value) is int and 1 <= value < 2**63 - 1


def capabilities_valid(value):
    return isinstance(value, list) and all(isinstance(item, str) and item for item in value)


def timestamp_valid(value):
    return type(value) is int and 0 <= value <= 253402300799


def timeline_cursor_valid(value):
    return type(value) is int and 0 <= value < 2**63


def decode_timeline(raw, mission_id, after):
    if not isinstance(raw, dict) or type(raw.get("mission_id")) is not int or raw["mission_id"] != mission_id:
        raise ValueError("Invalid supervisor timeline mission.")
    events = raw.get("events")
    next_after = raw.get("next_after")
    has_more = raw.get("has_more")
    if (not isinstance(events, list) or len(events) > 100 or not timeline_cursor_valid(next_after)
            or type(has_more) is not bool or (has_more and not events)):
        raise ValueError("Invalid supervisor timeline page.")
    previous = after
    for event in events:
        if not isinstance(event, dict) or not {"seq", "at_unix_s", "type", "child_id", "tool", "reason"} <= event.keys():
            raise ValueError("Invalid supervisor timeline event.")
        seq, event_type, reason = event["seq"], event["type"], event["reason"]
        if (not timeline_cursor_valid(seq) or seq <= previous or not timestamp_valid(event["at_unix_s"])
                or not isinstance(event_type, str) or event_type not in TIMELINE_TYPES
                or (reason is not None and not isinstance(reason, str)) or reason not in TIMELINE_REASONS):
            raise ValueError("Invalid supervisor timeline event.")
        child, tool = event["child_id"], event["tool"]
        if event_type.startswith("child_"):
            if not isinstance(child, str) or not re.fullmatch(rf"{mission_id}\.[1-9][0-9]*", child) or not isinstance(tool, str) or not tool:
                raise ValueError("Invalid supervisor timeline child.")
        elif child is not None or tool is not None:
            raise ValueError("Invalid supervisor timeline event scope.")
        previous = seq
    if next_after != previous:
        raise ValueError("Invalid supervisor timeline cursor.")
    return raw


def decode_mission(raw):
    if not isinstance(raw, dict):
        raise ValueError("Invalid supervisor mission.")
    mission_id = raw.get("mission_id")
    caps = raw.get("capabilities")
    agents = raw.get("agents")
    if (not mission_id_valid(mission_id) or not capabilities_valid(caps) or
            not isinstance(agents, list) or type(raw.get("external_data_allowed")) is not bool):
        raise ValueError("Invalid supervisor mission.")
    for field in ("goal", "status", "error"):
        if not isinstance(raw.get(field), str):
            raise ValueError("Invalid mission text.")
    for field in ("created_at", "deadline"):
        if not timestamp_valid(raw.get(field)):
            raise ValueError("Invalid mission timestamp.")
    for field in ("external_budget_tinybar", "spent_tinybar"):
        value = raw.get(field)
        if not isinstance(value, str) or not re.fullmatch(r"0|[1-9][0-9]*", value):
            raise ValueError("Invalid mission budget.")
    seen = set()
    for agent in agents:
        if not isinstance(agent, dict):
            raise ValueError("Invalid child agent.")
        child_id = agent.get("id")
        allowed = agent.get("capabilities")
        if (not isinstance(child_id, str) or not re.fullmatch(rf"{mission_id}\.[1-9][0-9]*", child_id)
                or child_id in seen or agent.get("parent") != str(mission_id)
                or not capabilities_valid(allowed) or len(allowed) != 1 or allowed[0] not in caps
                or not all(isinstance(agent.get(key), str) and agent[key] for key in ("role", "status"))
                or "result" not in agent):
            raise ValueError("Invalid supervisor child or capability.")
        seen.add(child_id)
    return raw


class MissionReader:
    def __init__(self, request=socket_request):
        self._request = request

    def list(self):
        missions = self._request("list")
        if not isinstance(missions, list):
            raise ValueError("Invalid supervisor mission list.")
        return [decode_mission(mission) for mission in missions]

    def get(self, mission_id):
        return self._mission_request("get", mission_id)

    def budget(self, mission_id):
        if not mission_id_valid(mission_id):
            raise ValueError("Invalid mission ID.")
        raw = self._request("mission.budget", mission_id=mission_id)
        if not isinstance(raw, dict) or not mission_id_valid(raw.get("mission_id")) or raw["mission_id"] != mission_id:
            raise ValueError("Invalid mission budget ID.")
        stages = raw.get("stages")
        if not isinstance(stages, list) or len(stages) > 2:
            raise ValueError("Invalid mission budget stages.")
        visible = []
        seen = set()
        for row in stages:
            if not isinstance(row, dict):
                raise ValueError("Invalid mission budget stage.")
            stage, decision, reason = row.get("stage"), row.get("decision"), row.get("reason")
            if (stage not in ("mission_plan", "summary") or stage in seen
                    or decision not in ("fits", "exceeds", "unavailable", "unmeasured")
                    or not isinstance(reason, str) or not re.fullmatch(r"[a-z][a-z_]{0,63}", reason)):
                raise ValueError("Invalid mission budget stage.")
            counts = tuple(row.get(field) for field in (
                "context_tokens", "prompt_tokens", "reserved_output_tokens", "completion_tokens",
            ))
            if not all(value is None or type(value) is int and 0 <= value < 2**31 for value in counts):
                raise ValueError("Invalid mission token count.")
            context, prompt, reserved, completion = counts
            if not reserved or (completion is not None and not 0 < completion <= reserved):
                raise ValueError("Invalid mission output reserve.")
            if decision in ("fits", "exceeds") and (
                not context or prompt is None or (prompt + reserved <= context) != (decision == "fits")
            ):
                raise ValueError("Inconsistent mission token limit.")
            seen.add(stage)
            visible.append(dict(stage=stage, decision=decision, reason=reason, context_tokens=context,
                                prompt_tokens=prompt, reserved_output_tokens=reserved, completion_tokens=completion))
        return visible

    def timeline(self, mission_id, after=0):
        if not mission_id_valid(mission_id) or not timeline_cursor_valid(after):
            raise ValueError("Invalid mission ID or timeline cursor.")
        try:
            raw = self._request("timeline", mission_id=mission_id, after=after)
        except SupervisorRejected as exc:
            if str(exc).rstrip(".") == "Unknown method or argument":
                raise TimelineUnavailable("This supervisor does not provide mission timelines.") from exc
            raise
        return decode_timeline(raw, mission_id, after)

    def _mission_request(self, method, mission_id):
        if not mission_id_valid(mission_id):
            raise ValueError("Invalid mission ID.")
        mission = decode_mission(self._request(method, mission_id=mission_id))
        if mission["mission_id"] != mission_id:
            raise ValueError("The supervisor returned a different mission.")
        return mission


class MissionController(MissionReader):
    def create(self, goal, capabilities, attachment=None):
        document = None
        if "summary" in capabilities:
            if not attachment:
                raise ValueError("Choose a UTF-8 attachment for document summary.")
            from mission_rpc import read_attachment

            document = read_attachment(attachment)
        mission = decode_mission(self._request("create", goal=goal, document=document,
                                               allow_tools=list(capabilities)))
        if mission["capabilities"] != list(capabilities):
            raise ValueError("The supervisor returned a different tool scope.")
        return mission

    def resume(self, mission_id):
        return self._mission_request("resume", mission_id)

    def cancel(self, mission_id):
        return self._mission_request("cancel", mission_id)


def memory_query(query):
    query = query.strip()
    if not query or "\x00" in query or len(query.encode("utf-8")) > 512:
        raise ValueError("Enter a search from 1 to 512 UTF-8 bytes.")
    return query


class OwnerInformation:
    """Read model readiness and saved checkpoint summaries through the owner socket."""

    def __init__(self, request=socket_request):
        self._request = request

    def model_status(self, *, context=None, prompt_tokens=None):
        params = {}
        if context is not None:
            params["context"] = context
        if prompt_tokens is not None:
            params["prompt_tokens"] = prompt_tokens
        status = self._request("model.status", **params)
        if not isinstance(status, dict):
            raise ValueError("Invalid model readiness.")
        rejections = status.get("candidate_rejections", [])
        if not isinstance(rejections, list) or len(rejections) > 2 or any(
                not isinstance(item, dict) or type(item.get("context_tokens")) is not int
                or item["context_tokens"] <= 0 or item.get("reason") != "token_budget_exceeds_context"
                for item in rejections):
            raise ValueError("Invalid model profile rejection.")
        if status.get("status") == "unavailable":
            if isinstance(status.get("reason"), str) and status["reason"]:
                return status
        if status.get("status") == "ready":
            numbers = ("context_tokens", "reserved_output_tokens", "max_prompt_tokens", "ready_slots")
            if (isinstance(status.get("model_id"), str) and status["model_id"]
                    and all(type(status.get(key)) is int and status[key] > 0 for key in numbers)
                    and status["max_prompt_tokens"] + status["reserved_output_tokens"] == status["context_tokens"]):
                return status
        raise ValueError("Invalid model readiness.")

    def memory_search(self, query):
        reply = self._request("memory.search", query=memory_query(query))
        matches = reply.get("matches") if isinstance(reply, dict) else None
        if not isinstance(matches, list) or len(matches) > 20:
            raise ValueError("Invalid memory search response.")
        for match in matches:
            if (not isinstance(match, dict) or match.get("source") not in ("supervisor", "agent_terminal")
                    or not mission_id_valid(match.get("mission_id")) or not timestamp_valid(match.get("created_at"))
                    or not all(isinstance(match.get(key), str) for key in ("goal", "status"))
                    or ("memory_scope" in match and match["memory_scope"] not in ("private", "task"))):
                raise ValueError("Invalid memory match.")
            checkpoint = match.get("checkpoint")
            if not isinstance(checkpoint, dict) or not isinstance(checkpoint.get("children"), list):
                raise ValueError("Invalid memory checkpoint.")
            seq = checkpoint.get("last_event_seq")
            if seq is not None and not timeline_cursor_valid(seq):
                raise ValueError("Invalid memory event cursor.")
            for child in checkpoint["children"]:
                if (not isinstance(child, dict) or not isinstance(child.get("tool"), str)
                        or (child.get("state") is not None and not isinstance(child["state"], str))):
                    raise ValueError("Invalid memory checkpoint child.")
        return matches
