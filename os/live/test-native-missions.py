#!/usr/bin/env python3
"""Exercise the installed GNOME mission UI in a disposable Debian user session."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time

LIB = Path("/usr/local/lib/nogra")
SHELL = "/usr/local/bin/nogra-shell"
sys.path.insert(0, str(LIB))


def witness(kind, **fields):
    print(json.dumps({"step": kind, **fields}, ensure_ascii=False), flush=True)


def shell(*args):
    command = subprocess.run([SHELL, *map(str, args)], capture_output=True, text=True, timeout=100)
    assert command.stdout, command.stderr
    return json.loads(command.stdout)


class PlannerFixture(BaseHTTPRequestHandler):
    """Local-only model responses. The supervisor still executes and validates every child."""

    def log_message(self, *_):
        pass

    def send_json(self, value, status=200):
        raw = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/health":
            self.send_json({"status": "ok"})
        elif self.path == "/v1/models":
            self.send_json({"data": [{"id": "nogra-qa"}]})
        else:
            self.send_json({}, 404)

    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert request["model"] == "nogra-qa"
        kind = request["response_format"]["json_schema"]["name"]
        text = request["messages"][-1]["content"]
        if kind == "mission_plan":
            allowed = request["response_format"]["json_schema"]["schema"]["properties"]["tasks"]["items"]["enum"]
            reply = {"tasks": [item for item in ("disk", "summary") if item in allowed]}
        else:
            assert kind == "summary"
            if text == self.server.hold_document:
                self.server.entered.set()
                assert self.server.release.wait(24), "QA did not release its held planner reply"
            if text == self.server.fail_once:
                self.server.fail_once = None
                self.send_json({"fixture": "one deliberate local error"}, 503)
                return
            reply = {"summary": "The note confirms the agreed opening time.", "evidence": text.strip()}
        self.send_json({"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(reply)}}]})


def gtk_probe(mission_id):
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import GLib, Gtk
    import mission_view
    from mission_view_client import MissionReader

    reader = MissionReader()
    expected = reader.get(mission_id)
    page = reader.timeline(mission_id)
    expected_timeline = mission_view.timeline_text(page["events"])
    label, _ = mission_view.mission_summary(expected, time.time())
    expected_title = f"NograOS Mission Control · #{mission_id} · {label}"
    base = Gtk.Application
    outcome = {}
    timeout = time.monotonic() + 16

    def descendants(widget):
        yield widget
        if isinstance(widget, Gtk.Container):
            for child in widget.get_children():
                yield from descendants(child)

    def buffer_text(widget):
        data = widget.get_buffer()
        return data.get_text(*data.get_bounds(), False)

    class ObservedApplication(base):
        def run(self, args):
            GLib.timeout_add(125, inspect, self)
            return super().run(args)

    def inspect(app):
        try:
            window = app.get_active_window()
            if window is None or window.get_title() != expected_title:
                if time.monotonic() < timeout:
                    return True
                raise AssertionError(f"Expected {expected_title}, got {window.get_title() if window else None}")
            widgets = {widget.get_accessible().get_name(): widget for widget in descendants(window)
                       if isinstance(widget, (Gtk.TreeView, Gtk.TextView))}
            timeline = buffer_text(widgets["Recorded mission timeline"])
            if timeline != expected_timeline and time.monotonic() < timeout:
                return True
            assert timeline == expected_timeline, timeline
            labels = {widget.get_text() for widget in descendants(window) if isinstance(widget, Gtk.Label)}
            assert window.get_style_context().has_class("nogra-native")
            assert {"Mission Control", "Saved missions", "Granted tools", "External data",
                    "Spent / budget", label} <= labels
            graph = widgets["Agent graph"]
            model = graph.get_model()
            root = model.get_iter_first()
            assert model[root][0] == str(mission_id)
            assert model[root][2] == (", ".join(expected["capabilities"]) or "None")
            children = []
            row = model.iter_children(root)
            for agent in expected["agents"]:
                assert row is not None
                values = [model[row][column] for column in range(4)]
                assert values == [agent["id"], agent["role"], agent["capabilities"][0], agent["status"]]
                graph.get_selection().select_iter(row)
                assert buffer_text(widgets["Selected child result"]) == mission_view.result_text(agent)
                children.append(values)
                row = model.iter_next(row)
            assert row is None
            outcome.update(id=mission_id, state=expected["status"], children=children,
                           events=[event["type"] for event in page["events"]])
        except Exception as exc:
            outcome["error"] = str(exc) or type(exc).__name__
        app.quit()
        return False

    Gtk.Application = ObservedApplication
    mission_view.main(["--mission-id", str(mission_id)])
    assert outcome and "error" not in outcome, outcome
    print(json.dumps(outcome), flush=True)


def probe(mission_id):
    result = subprocess.run([sys.executable, "-B", __file__, "probe", str(mission_id)],
                            capture_output=True, text=True, timeout=25)
    assert result.returncode == 0, (result.stdout, result.stderr)
    return json.loads(result.stdout)


@contextmanager
def resume_async(mission):
    with subprocess.Popen([SHELL, "resume", str(mission)], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True) as worker:
        try:
            yield worker
        finally:
            if worker.poll() is None:
                worker.terminate()


def expect_readiness(expected, **overrides):
    command = subprocess.run([sys.executable, "-B", str(LIB / "first_boot.py"), "--check"],
                             env={**os.environ, **overrides}, capture_output=True, text=True, timeout=22)
    assert command.stdout, command.stderr
    report = json.loads(command.stdout)
    assert {name: item["ready"] for name, item in report.items()} == expected, report


def systems(*args):
    environ = {key: value for key, value in os.environ.items() if key != "DBUS_SESSION_BUS_ADDRESS"}
    subprocess.run(["systemctl", "--user", *args], env=environ, check=True, timeout=30)


def run():
    from mission_view_client import MissionController

    assert os.environ.get("NOGRA_DISPOSABLE_DEBIAN_QA") == "1", "Run in a disposable Debian QA user session"
    reader = MissionController()
    with TemporaryDirectory(prefix="nogra-gnome-qa-") as temporary, ThreadingHTTPServer(
            ("127.0.0.1", 0), PlannerFixture) as model:
        work = Path(temporary)
        model.hold_document = None
        model.fail_once = None
        model.entered = threading.Event()
        model.release = threading.Event()
        worker = threading.Thread(target=model.serve_forever, daemon=True)
        worker.start()
        os.environ.update(XDG_STATE_HOME=str(work / "state"), NOGRA_AGENT_MODEL="nogra-qa",
                          NOGRA_AGENT_MODEL_PORT=str(model.server_port))
        systems("set-environment", *(key + "=" + os.environ[key] for key in
                                     ("XDG_STATE_HOME", "NOGRA_AGENT_MODEL", "NOGRA_AGENT_MODEL_PORT")))
        systems("start", "nogra-supervisor.socket")
        socket_path = Path(os.environ["XDG_RUNTIME_DIR"]) / "nogra-supervisor.sock"
        assert stat.S_IMODE(socket_path.stat().st_mode) == 0o600
        try:
            assert any(tool["id"] == "disk" for tool in shell("tools"))
            expect_readiness({"supervisor": True, "model": True})
            expect_readiness({"supervisor": True, "model": False}, NOGRA_AGENT_MODEL="missing-alias")
            missing = work / "no-socket"
            missing.mkdir(mode=0o700)
            expect_readiness({"supervisor": False, "model": True}, XDG_RUNTIME_DIR=str(missing))
            launcher = "from gi.repository import Gio; " \
                       "app = Gio.DesktopAppInfo.new('nogra-first-boot.desktop'); assert app and app.launch([], None)"
            subprocess.run([sys.executable, "-B", "-c", launcher], check=True, timeout=12)
            for _ in range(40):
                window = subprocess.run(["xdotool", "search", "--name", "^NograOS Start$"], capture_output=True)
                if window.returncode == 0:
                    break
                time.sleep(0.25)
            assert window.returncode == 0, "NograOS Start did not open from the installed launcher"
            witness("first-boot", launched=True, ready=True, missing_model=True, missing_socket=True)

            def create(text):
                attachment = work / "note.txt"
                attachment.write_text(text, encoding="utf-8")
                return shell("create", "Inspect disk space and summarize my note.", "--allow-tool", "disk",
                             "--allow-tool", "summary", "--file", attachment)["mission_id"]

            note = "The library opens at 09:00 on weekdays."
            mission = create(note)
            witness("shell-created", id=mission, capabilities=reader.get(mission)["capabilities"])
            model.hold_document = note
            with resume_async(mission) as request:
                assert model.entered.wait(16)
                witness("gnome-running", **probe(mission))
                model.release.set()
                stdout, stderr = request.communicate(timeout=20)
                assert request.returncode == 0, stderr
                final = json.loads(stdout)
            assert final == shell("get", mission) == reader.get(mission)
            assert final["agents"][0]["result"]["total_bytes"] > 0
            assert final["agents"][1]["result"]["evidence"] == note
            assert shell("timeline", mission, "--after", 0) == reader.timeline(mission)
            witness("gnome-completed-reopened", **probe(mission), disk=final["agents"][0]["result"], evidence=note)

            note = "Cancel this isolated QA document."
            cancelled = create(note)
            model.hold_document = note
            model.entered.clear()
            model.release.clear()
            with resume_async(cancelled) as request:
                assert model.entered.wait(16)
                assert reader.cancel(cancelled)["status"] == "cancelled"
                model.release.set()
                request.communicate(timeout=20)
                assert request.returncode == 1
            assert reader.get(cancelled)["agents"][1]["result"] is None
            witness("gnome-cancelled", **probe(cancelled))

            note = "Recovered from an isolated model reply failure."
            recovery = create(note)
            model.fail_once = note
            assert shell("resume", recovery)["status"] == "failed"
            assert reader.resume(recovery)["status"] == "completed"
            assert "recovery_started" in [event["type"] for event in reader.timeline(recovery)["events"]]
            witness("gnome-recovered", **probe(recovery))
        finally:
            model.release.set()
            model.shutdown()
            worker.join()
            systems("unset-environment", "XDG_STATE_HOME", "NOGRA_AGENT_MODEL", "NOGRA_AGENT_MODEL_PORT")
    witness("acceptance", status="passed")


if __name__ == "__main__":
    if sys.argv[1:2] == ["probe"]:
        gtk_probe(int(sys.argv[2]))
    else:
        run()
