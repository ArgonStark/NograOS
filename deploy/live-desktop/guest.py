#!/usr/bin/python3 -B
"""Semantic controls for the disposable RC9 GNOME live user only."""
import json
import os
from pathlib import Path
import queue
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid

import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gio, GLib, Gtk

PORT = "/dev/virtio-ports/org.nograos.desktop"
SOURCE = "/usr/local/lib/nogra"
sys.path.insert(0, SOURCE)
import mission_view

mission_started = False
outcome = None
view = "desktop"
mission_id = None


def descendants(widget):
    yield widget
    if isinstance(widget, Gtk.Container):
        for child in widget.get_children():
            yield from descendants(child)


def mission_window():
    return next((w for w in Gtk.Window.list_toplevels() if isinstance(w, Gtk.ApplicationWindow)), None)


def select_page(index):
    window = mission_window()
    if not window:
        return GLib.SOURCE_CONTINUE
    for widget in descendants(window):
        if isinstance(widget, Gtk.Notebook):
            widget.set_current_page(index)
            break
    window.maximize()
    window.present()
    return GLib.SOURCE_REMOVE


def open_mission():
    global mission_started, mission_id
    if not mission_started:
        mission_started = True
        try:
            proc = subprocess.run(["/usr/local/bin/nogra-shell", "create", "Inspect the guest disk budget.", "--allow-tool", "disk"],
                                  capture_output=True, timeout=7, check=True)
            value = json.loads(proc.stdout).get("mission_id")
            if type(value) is int and value > 0:
                mission_id = value
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        GLib.timeout_add(250, select_page, 1)
        GLib.idle_add(lambda: mission_view.main(["--mission-id", str(mission_id)] if mission_id else []))
    else:
        select_page(1)


def compute():
    with tempfile.TemporaryDirectory(prefix="nogra-desktop-review-") as work:
        root = Path(work)
        order = json.loads(Path("/usr/share/nogra/demo-order.json").read_text())
        order["order_id"] = "desktop-" + uuid.uuid4().hex[:12]
        (root/"order.json").write_text(json.dumps(order))
        dbfile = root/"mission.sqlite3"
        subprocess.run(["/usr/local/bin/nogra-intake", dbfile, root/"order.json"], capture_output=True, check=True, timeout=8)
        subprocess.run([SOURCE+"/local_tool.py", dbfile, order["order_id"], "notice", "count-document-bytes"],
                       capture_output=True, check=True, timeout=8)
        with sqlite3.connect(dbfile) as db:
            snapshot, = db.execute("SELECT snapshot_json FROM admissions WHERE order_id=?", (order["order_id"],)).fetchone()
            status, count = db.execute("SELECT status,byte_count FROM local_tool_events WHERE order_id=?", (order["order_id"],)).fetchone()
        data = json.loads(snapshot)
        if data["guard"]["decision"] != "approved" or status != "completed" or type(count) is not int:
            raise ValueError("Unexpected tool result")
        return (order["order_id"], int(data["quote"]["amount_atomic"]), count)


def economic():
    global outcome
    if outcome is not None:
        outcome.present()
        return
    window = Gtk.Window(title="NograOS · Economic mission")
    outcome = window
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin=38)
    window.add(box)
    from native_style import style_window, styled
    style_window(window, Gtk, subtitle="Disposable guest")
    def label(text, css):
        item = styled(Gtk.Label(label=text, xalign=0, wrap=True), css)
        box.pack_start(item, False, False, 0)
        return item
    label("Economic mission", "nogra-heading")
    label("Measure a document within a fixed budget", "nogra-section-title")
    label("A local RC9 tool counts the bytes in the sample library notice. The spending ceiling is 10,000 tinybar.", "nogra-muted")
    state = label("Checking the quote and running the local tool…", "nogra-section-title")
    detail = label("", "nogra-muted")
    def run():
        try:
            identity, amount, count = compute()
            text = f"Guard approved · {count} bytes counted"
            facts = f"Quote {amount:,} tinybar · Spent 0 tinybar\nMission {identity}"
        except (OSError, ValueError, TypeError, KeyError, sqlite3.Error, subprocess.SubprocessError):
            text, facts = "The mission could not complete.", "The guest did not return a verified local result."
        def finish():
            state.set_text(text)
            detail.set_text(facts)
            return GLib.SOURCE_REMOVE
        GLib.idle_add(finish)
    window.maximize()
    window.show_all()
    window.present()
    threading.Thread(target=run, daemon=True).start()


def apply(command):
    global view
    if command == "mission":
        if outcome: outcome.hide()
        open_mission()
    elif command == "graph":
        if outcome: outcome.hide()
        if not mission_started: open_mission()
        GLib.timeout_add(400, select_page, 0)
    elif command == "economic":
        economic()
        if outcome: outcome.show_all(); outcome.present()
    elif command != "ready":
        return "denied"
    if command != "ready":
        view = command
    return view


def control():
    while True:
        try:
            with open(PORT, "r+b", buffering=0) as port:
                while True:
                    line = port.readline(32)
                    if not line: break
                    key = line.decode("ascii").strip()
                    reply = queue.Queue(maxsize=1)
                    def dispatch(key=key, reply=reply):
                        try: reply.put(apply(key))
                        except Exception: reply.put("unavailable")
                        return GLib.SOURCE_REMOVE
                    GLib.idle_add(dispatch)
                    port.write((reply.get(timeout=12)+"\n").encode())
        except (OSError, ValueError, queue.Empty):
            pass
        time.sleep(.5)


if __name__ == "__main__":
    os.umask(0o077)
    Gio.Settings.new("org.gnome.desktop.session").set_uint("idle-delay", 0)
    Gio.Settings.new("org.gnome.desktop.screensaver").set_boolean("lock-enabled", False)
    threading.Thread(target=control, daemon=True).start()
    Gtk.main()
