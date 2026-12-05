"""Local owner wallet controls and the installed bounded stdin adapter."""
import json
import os
from pathlib import Path
import re
import subprocess
from threading import Thread

from native_style import styled


WALLET_BRIDGE = Path(__file__).with_name("native-wallet.mjs")
NODE = "/usr/bin/node"
ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
MIN_PASSPHRASE = 12
MAX_PASSPHRASE = 1024


class PassphraseError(ValueError):
    """A validation message suitable for the wallet dialog."""


def wipe(secret):
    secret[:] = b"\x00" * len(secret)


def wallet_call(operation, secret=None):
    if operation not in ("inspect", "create") or (operation == "inspect" and secret is not None):
        raise ValueError("Invalid wallet operation.")
    if operation == "create" and (not isinstance(secret, bytearray) or not MIN_PASSPHRASE <= len(secret) <= MAX_PASSPHRASE):
        raise ValueError("Invalid passphrase input.")
    environment = {"HOME": str(Path.home())}
    state = os.environ.get("XDG_STATE_HOME", "")
    if os.path.isabs(state):
        environment["XDG_STATE_HOME"] = state
    unavailable = {"state": "unavailable"}
    try:
        result = subprocess.run([NODE, str(WALLET_BRIDGE), operation], input=secret if secret is not None else b"",
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=environment,
                                cwd="/", timeout=40, check=False)
        if result.returncode or len(result.stdout) > 512:
            return unavailable
        data = json.loads(result.stdout)
    except (OSError, ValueError, RecursionError, subprocess.TimeoutExpired):
        return unavailable
    if data == {"state": "live_session"}:
        return data
    if operation == "inspect" and data == {"state": "absent"}:
        return data
    if (isinstance(data, dict) and set(data) == {"state", "address", "authenticated"}
            and data["state"] == "local_unfunded" and isinstance(data["address"], str)
            and ADDRESS.fullmatch(data["address"]) and data["authenticated"] is (operation == "create")):
        return data
    return unavailable


def confirm_create(parent, Gtk):
    dialog = Gtk.Dialog(title="Create encrypted wallet", transient_for=parent, modal=True, destroy_with_parent=True)
    dialog.add_buttons("Cancel", Gtk.ResponseType.CANCEL, "Create encrypted wallet", Gtk.ResponseType.OK)
    dialog.set_default_response(Gtk.ResponseType.CANCEL)
    box = dialog.get_content_area()
    box.set_spacing(8)
    box.set_border_width(16)
    box.add(Gtk.Label(label="Use a strong passphrase for the encrypted key on this device.", xalign=0, wrap=True))
    entries = []
    for label in ("Passphrase", "Repeat passphrase"):
        entry = Gtk.Entry(placeholder_text=label, visibility=False, input_purpose=Gtk.InputPurpose.PASSWORD)
        entry.get_accessible().set_name(label)
        entry.set_max_length(MAX_PASSPHRASE)
        box.add(entry)
        entries.append(entry)
    dialog.show_all()
    first, repeated = bytearray(), bytearray()
    accepted = False
    try:
        if dialog.run() != Gtk.ResponseType.OK:
            return None
        first.extend(entries[0].get_text().encode("utf-8"))
        repeated.extend(entries[1].get_text().encode("utf-8"))
        if first != repeated:
            raise PassphraseError("Passphrases must match.")
        if not MIN_PASSPHRASE <= len(first) <= MAX_PASSPHRASE:
            raise PassphraseError("Use a passphrase between 12 and 1024 UTF-8 bytes.")
        accepted = True
        return first
    finally:
        for entry in entries:
            entry.set_text("")
        dialog.destroy()
        wipe(repeated)
        if not accepted:
            wipe(first)


def add_local_wallet(parent, body, Gtk, GLib):
    card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8), "nogra-panel")
    card.pack_start(styled(Gtk.Label(label="Encrypted local wallet", xalign=0), "nogra-section-title"), False, False, 0)
    status = Gtk.Label(xalign=0, wrap=True, max_width_chars=58)
    status.get_accessible().set_name("Local wallet status")
    face = Gtk.Label(xalign=0, selectable=True)
    face.set_no_show_all(True)
    face.get_accessible().set_name("Local EVM address")
    controls = Gtk.Box(spacing=8)
    refresh = Gtk.Button(label="Check local wallet")
    create = styled(Gtk.Button(label="Create local wallet"), "nogra-primary")
    create.set_sensitive(False)
    controls.pack_start(refresh, False, False, 0)
    controls.pack_start(create, False, False, 0)
    card.pack_start(status, False, False, 0)
    card.pack_start(face, False, False, 0)
    card.pack_start(controls, False, False, 0)
    body.pack_start(card, False, False, 0)
    closed = False

    def close(_widget):
        nonlocal closed
        closed = True

    def show(operation, result):
        if closed:
            return GLib.SOURCE_REMOVE
        refresh.set_sensitive(True)
        state = result["state"]
        create.set_sensitive(state == "absent")
        face.hide()
        if state == "local_unfunded":
            note = "Encrypted wallet created on this device." if operation == "create" else "Saved public address. The encrypted key stays locked."
            status.set_text(f"{note} Local EVM address awaiting account registration.")
            face.set_text(result["address"])
            face.show()
        elif state == "absent":
            status.set_text("Create an encrypted key on this device to get a local EVM address.")
        elif state == "live_session":
            status.set_text("Open Wallet after installing NograOS to save an encrypted key on this device.")
        elif operation == "create":
            status.set_text("The wallet could not be created. Check local wallet storage before trying again.")
        else:
            status.set_text("The encrypted wallet or its local helper is unavailable.")
        return GLib.SOURCE_REMOVE

    def start(operation, secret=None):
        create.set_sensitive(False)
        refresh.set_sensitive(False)
        status.set_text("Creating encrypted wallet…" if operation == "create" else "Checking local wallet…")

        def work():
            try:
                result = wallet_call(operation, secret)
            finally:
                if secret is not None:
                    wipe(secret)
            GLib.idle_add(show, operation, result)

        try:
            Thread(target=work, daemon=True).start()
        except RuntimeError:
            if secret is not None:
                wipe(secret)
            show(operation, {"state": "unavailable"})

    def request_create(_button):
        if not create.get_sensitive():
            return
        try:
            secret = confirm_create(parent, Gtk)
        except PassphraseError as exc:
            status.set_text(str(exc))
            return
        except UnicodeError:
            status.set_text("Use a valid UTF-8 passphrase.")
            return
        if secret is not None:
            start("create", secret)

    parent.connect("destroy", close)
    refresh.connect("clicked", lambda _button: start("inspect"))
    create.connect("clicked", request_create)
    start("inspect")
