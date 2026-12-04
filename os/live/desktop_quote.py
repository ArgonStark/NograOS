#!/usr/bin/env python3
"""Create a local mission quote from the GNOME desktop."""
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import threading
import uuid

from serve import ThreadingHTTPServer, handler_for


INTAKE = "/usr/local/bin/nogra-intake"
WEB = Path("/usr/share/nogra/mission-control")


def personal_database():
    base = Path(os.environ.get("XDG_STATE_HOME", ""))
    if not base.is_absolute():
        base = Path.home() / ".local/state"
    directory = base / "nograos/desktop-missions"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("The mission directory must be private to your account.")
    path = directory / "orders.sqlite3"
    with os.fdopen(os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("The mission database must be private to your account.")
    return path


def submit(database, order):
    reply = subprocess.run([INTAKE, "--stdin", database], input=json.dumps(order).encode(),
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
    if reply.returncode == 2:
        raise ValueError("Enter a question, a document and a positive whole-number budget. "
                         "The question can use up to 512 UTF-8 bytes and the document up to 8192.")
    if reply.returncode:
        raise ValueError("The local intake could not save this quote.")
    return json.loads(reply.stdout)


def main():
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gio, GLib, Gtk

    os.umask(0o077)
    window = Gtk.Window(title="New mission quote")
    window.set_default_size(520, 440)
    window.set_border_width(18)
    column = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
    window.add(column)
    form = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    column.pack_start(form, True, True, 0)

    def field(name, widget, expand=False):
        label = Gtk.Label(label=name, xalign=0)
        label.set_mnemonic_widget(widget)
        form.pack_start(label, False, False, 0)
        form.pack_start(widget, expand, expand, 0)

    question = Gtk.Entry()
    field("Question", question)
    document = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR)
    scroll = Gtk.ScrolledWindow()
    scroll.set_min_content_height(90)
    scroll.add(document)
    field("Document text", scroll, True)
    budget = Gtk.Entry(text="10000")
    field("Maximum price (tinybar)", budget)
    seconds = Gtk.SpinButton.new_with_range(1, 86400, 1)
    seconds.set_value(60)
    field("Delivery window (seconds)", seconds)

    note = Gtk.Label(label="A quote is saved locally. Payment requires a separate step.", xalign=0)
    note.set_line_wrap(True)
    note.set_selectable(True)
    column.pack_start(note, False, False, 0)
    button = Gtk.Button(label="Get quote")
    column.pack_start(button, False, False, 0)
    order_id = uuid.uuid4().hex
    viewer = None
    handoff_dir = None

    def show_result(database, snapshot, error):
        nonlocal viewer, handoff_dir
        if error is not None:
            note.set_text(error)
            form.set_sensitive(True)
            button.set_sensitive(True)
            return False
        quote = snapshot["quote"]
        note.set_text(f'{snapshot["guard"]["decision"].capitalize()} · {quote["amount_atomic"]} tinybar · '
                      f'{quote["estimated_seconds"]} s\n{snapshot["guard"]["reason"]}\nOrder {order_id}'
                      '\nKeep this window open while viewing the quote in Mission Control.')
        button.set_label("Open in Mission Control")
        try:
            viewer = ThreadingHTTPServer(("127.0.0.1", 0), handler_for(database, WEB, order_id=order_id))
            handoff_dir = tempfile.TemporaryDirectory(prefix="nogra-view-", dir=GLib.get_user_runtime_dir())
            handoff = Path(handoff_dir.name) / "open.html"
            target = f"http://127.0.0.1:{viewer.server_port}/?order={order_id}"
            handoff.write_text(f'<!doctype html><meta name="referrer" content="no-referrer">'
                               f'<meta http-equiv="refresh" content="0;url={target}">'
                               f'<a href="{target}">Open Mission Control</a>', encoding="utf-8")
        except (OSError, ValueError):
            if viewer is not None:
                viewer.server_close()
                viewer = None
            note.set_text(note.get_text() + "\nThe quote is saved. The local viewer is unavailable.")
            return False
        threading.Thread(target=viewer.serve_forever, daemon=True).start()
        button.set_sensitive(True)
        return False

    def clicked(_button):
        if viewer is not None:
            try:
                browser = Gio.AppInfo.get_default_for_uri_scheme("http")
                if browser is None:
                    raise ValueError("No default browser")
                browser.launch_uris([(Path(handoff_dir.name) / "open.html").as_uri()], None)
            except (ValueError, GLib.Error):
                note.set_text("Choose a default web browser in GNOME Settings, then try again.")
            return
        buffer = document.get_buffer()
        order = {"version": 1, "order_id": order_id, "network": "hedera:mainnet", "asset": "0.0.0",
                 "max_amount_atomic": budget.get_text().strip(), "delivery_window_secs": seconds.get_value_as_int(),
                 "question": question.get_text(), "documents": [
                     {"id": "document", "text": buffer.get_text(*buffer.get_bounds(), False)}]}
        form.set_sensitive(False)
        button.set_sensitive(False)
        note.set_text("Requesting a local quote…")

        def save():
            try:
                database = personal_database()
                snapshot = submit(database, order)
            except ValueError as exc:
                GLib.idle_add(show_result, None, None, str(exc))
            except (OSError, subprocess.TimeoutExpired):
                GLib.idle_add(show_result, None, None, "Local intake unavailable. Try again.")
            else:
                GLib.idle_add(show_result, database, snapshot, None)

        threading.Thread(target=save, daemon=True).start()

    button.connect("clicked", clicked)
    window.connect("destroy", Gtk.main_quit)
    window.show_all()
    Gtk.main()
    if viewer is not None:
        viewer.shutdown()
        viewer.server_close()
    if handoff_dir is not None:
        handoff_dir.cleanup()


if __name__ == "__main__":
    main()
