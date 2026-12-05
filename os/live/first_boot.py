#!/usr/bin/env python3
"""First-boot readiness checks for the native NograOS desktop."""
import argparse
from contextlib import closing
from dataclasses import asdict, dataclass
import http.client
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import threading

from agent_terminal import __file__ as terminal_path


@dataclass(frozen=True)
class Check:
    ready: bool
    detail: str


def check_supervisor(environ=os.environ, run=subprocess.run):
    root = environ.get("XDG_RUNTIME_DIR", "")
    directory = Path(root)
    if not directory.is_absolute() or not hasattr(os, "getuid"):
        return Check(False, "Open NograOS Start from your GNOME user session.")
    try:
        for path, kind in ((directory, stat.S_ISDIR), (directory / "nogra-supervisor.sock", stat.S_ISSOCK)):
            info = path.lstat()
            if not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                return Check(False, "The supervisor socket and its directory must be private to your user.")
    except FileNotFoundError:
        return Check(False, "Supervisor socket missing. Run systemctl --user start nogra-supervisor.socket, then Refresh.")
    except OSError:
        return Check(False, "Cannot read the supervisor socket. Check your GNOME user session and Refresh.")

    try:
        # Check the owner RPC through its tool list without reading mission history.
        client = Path(terminal_path).with_name("mission_rpc.py")
        status = run([sys.executable, "-B", str(client), "tools"], env=environ,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return Check(False, "The supervisor RPC did not answer. Check nogra-supervisor.socket in the user session, then Refresh.")
    if status.returncode != 0:
        return Check(False, "The supervisor rejected its local read. Check the user service, then Refresh.")
    return Check(True, "The private supervisor socket answered a local read.")


def check_model(environ=os.environ):
    alias = environ.get("NOGRA_AGENT_MODEL", "nogra-local")
    try:
        port = int(environ.get("NOGRA_AGENT_MODEL_PORT", "8080"))
        if not 1 <= port <= 65535 or not alias.strip():
            raise ValueError
    except ValueError:
        return Check(False, "Set NOGRA_AGENT_MODEL to an alias and NOGRA_AGENT_MODEL_PORT to a port from 1 to 65535.")

    endpoint = f"127.0.0.1:{port}"
    try:
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as connection:
            connection.request("GET", "/health")
            response = connection.getresponse()
            if response.status == 503:
                return Check(False, f"The local model at {endpoint} is loading or unavailable. Refresh after it is ready.")
            if response.status != 200:
                return Check(False, f"Local model health at {endpoint} returned HTTP {response.status}. Check the server and Refresh.")
            raw = response.read(4097)
        health = json.loads(raw) if len(raw) <= 4096 else None
        if not isinstance(health, dict) or health.get("status") != "ok":
            return Check(False, f"Could not confirm model health at {endpoint}. Check the local llama.cpp server.")
    except (ValueError, RecursionError):
        return Check(False, f"Invalid model health response at {endpoint}. Check the local llama.cpp server.")
    except (OSError, http.client.HTTPException):
        return Check(False, f"Local model unavailable at {endpoint}. Start llama.cpp with alias {json.dumps(alias)}, then Refresh.")
    try:
        status = subprocess.run([sys.executable, "-X", "utf8", "-B", terminal_path,
                                 "--model", alias, "--model-port", str(port), "status"],
                                stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8",
                                timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return Check(False, "The local model alias could not be checked. Try Refresh.")
    return Check(status.returncode == 0, status.stdout.strip() or "The local model alias could not be checked.")


def readiness(probe_socket=check_supervisor, probe_model=check_model):
    return {"supervisor": probe_socket(), "model": probe_model()}


def find_desktop_app(create, *desktop_ids):
    for desktop_id in desktop_ids:
        try:
            target = create(desktop_id)
        except TypeError:
            # PyGObject raises TypeError when the constructor returns NULL.
            continue
        if target is not None:
            return target
    return None


def show_window():
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gio, GLib, Gtk

    app = Gtk.Application(application_id="org.nograos.FirstBoot")

    def activate(application):
        if application.get_active_window():
            application.get_active_window().present()
            return
        window = Gtk.ApplicationWindow(application=application, title="NograOS Start")
        window.set_default_size(600, 400)
        settings = Gtk.Settings.get_default()
        settings.set_property("gtk-application-prefer-dark-theme", True)
        settings.set_property("gtk-font-name", "Inter 11")
        column = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14, margin=20)
        window.add(column)

        def line(text, parent=column):
            widget = Gtk.Label(label=text, xalign=0, wrap=True, selectable=True)
            parent.pack_start(widget, False, False, 0)
            return widget

        heading = line("Start NograOS")
        heading.get_style_context().add_class("title-1")
        line("Check the private supervisor and local model configured for this desktop session.")
        checks = {}
        for key, title in (("supervisor", "Supervisor socket"), ("model", "Local model")):
            frame = Gtk.Frame(label=title)
            body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4, margin=12)
            frame.add(body)
            column.pack_start(frame, False, False, 0)
            state = line("Checking…", body)
            state.get_style_context().add_class("heading")
            checks[key] = (state, line("", body))

        buttons = Gtk.ButtonBox(orientation=Gtk.Orientation.HORIZONTAL, spacing=8, layout_style=Gtk.ButtonBoxStyle.START)
        column.pack_start(buttons, False, False, 0)
        refresh = Gtk.Button(label="Refresh")
        shell = Gtk.Button(label="Open Nogra Shell")
        missions = Gtk.Button(label="Open Missions")
        for button in (refresh, shell, missions):
            buttons.add(button)
        hint = line("")
        closed = False

        create_app = Gio.DesktopAppInfo.new
        shell_ids = ("nogra-shell.desktop", "nogra-agent-terminal.desktop")
        mission_ids = ("nogra-mission-view.desktop",)

        def update_launchers():
            shell.set_sensitive(find_desktop_app(create_app, *shell_ids) is not None)
            missions.set_sensitive(find_desktop_app(create_app, *mission_ids) is not None)
            tip = "Use /mission in Agent Terminal to start a supervised goal." if shell.get_sensitive() else (
                "Open GNOME Terminal and use nogra-shell in your user session.")
            if not missions.get_sensitive():
                tip += " The native Missions launcher is unavailable in this build. Use nogra-shell list or nogra-shell get ID."
            hint.set_text(tip)

        def apply(report):
            if closed:
                return False
            for key, check in report.items():
                state, detail = checks[key]
                state.set_text("Ready" if check.ready else "Needs attention")
                detail.set_text(check.detail)
            update_launchers()
            refresh.set_sensitive(True)
            return False

        def recheck(_button=None):
            refresh.set_sensitive(False)
            for state, detail in checks.values():
                state.set_text("Checking…")
                detail.set_text("")

            def read_checks():
                GLib.idle_add(apply, readiness())

            threading.Thread(target=read_checks, daemon=True).start()

        def launch(_button, *desktop_ids):
            target = find_desktop_app(create_app, *desktop_ids)
            try:
                if target is not None and target.launch([], None):
                    return
            except GLib.Error:
                pass
            hint.set_text("The application could not open. Check GNOME Activities and select Refresh.")

        def on_destroy(_window):
            nonlocal closed
            closed = True

        refresh.connect("clicked", recheck)
        shell.connect("clicked", launch, *shell_ids)
        missions.connect("clicked", launch, *mission_ids)
        window.connect("destroy", on_destroy)
        update_launchers()
        window.show_all()
        recheck()

    app.connect("activate", activate)
    return app.run([])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="print the two readiness checks as JSON")
    args = parser.parse_args(argv)
    if args.check:
        report = readiness()
        print(json.dumps({key: asdict(value) for key, value in report.items()}, ensure_ascii=False))
        return int(not all(item.ready for item in report.values()))
    return show_window()


if __name__ == "__main__":
    raise SystemExit(main())
