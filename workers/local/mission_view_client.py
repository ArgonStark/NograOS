"""Read and control missions through the GNOME user's private Unix socket."""
import json
import os
from pathlib import Path
import re
import socket
import stat

class SupervisorUnavailable(Exception):
    """The owner session's local supervisor socket could not be reached."""


class SupervisorRejected(ValueError):
    """The supervisor returned a well-formed error response."""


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
    if method not in {"list", "get", "create", "resume", "cancel", "timeline"}:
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
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(160 if method == "resume" else 4)
            connection.connect(str(path))
            with connection.makefile("rwb") as stream:
                return exchange(stream, method, **params)
    except OSError as exc:
        raise SupervisorUnavailable("The supervisor socket is unavailable. Try Refresh from the GNOME session.") from exc


def mission_id_valid(value):
    return type(value) is int and 1 <= value < 2**63 - 1


def capabilities_valid(value):
    return isinstance(value, list) and all(isinstance(item, str) and item for item in value)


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
        if type(raw.get(field)) is not int or not 0 <= raw[field] <= 253402300799:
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
