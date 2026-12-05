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
ACCOUNT = re.compile(r"(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})\.([1-9]\d{0,18})")
PUBLIC_KEY = re.compile(r"0[23][0-9a-f]{64}")
RAW_KEY = re.compile(rb"[0-9a-fA-F]{64}")
RAW_KEY_BYTES = 64
MIN_PASSPHRASE = 12
MAX_PASSPHRASE = 1024
MAX_SOURCE = 4096
MAX_COMPONENT = 9_223_372_036_854_775_807
UNSUPPORTED = ("This wallet supports single-key ECDSA secp256k1 Hedera accounts. Use a NograOS encrypted keystore "
               "or a 64-digit hexadecimal ECDSA private key. Leave seed phrases and other account types in their own wallet.")


def canonical_account(value):
    return isinstance(value, str) and bool(ACCOUNT.fullmatch(value)) and all(
        int(part) <= MAX_COMPONENT for part in value.split("."))


class PassphraseError(ValueError):
    """A validation message suitable for the wallet dialog."""


def wipe(secret):
    secret[:] = b"\x00" * len(secret)


def wallet_call(operation, secret=None, source=None, account=None):
    if operation not in ("inspect", "create", "import", "attach") or (operation == "inspect" and secret is not None):
        raise ValueError("Invalid wallet operation.")
    if operation != "inspect":
        offset = RAW_KEY_BYTES if operation == "attach" else 0
        if not isinstance(secret, bytearray) or not MIN_PASSPHRASE <= len(secret) - offset <= MAX_PASSPHRASE:
            raise ValueError("Invalid passphrase input.")
        if offset and not RAW_KEY.fullmatch(secret, 0, offset):
            raise ValueError("Invalid private key format.")
    arguments = [NODE, str(WALLET_BRIDGE), operation]
    if operation == "import":
        if (not isinstance(source, str) or not os.path.isabs(source) or len(source) > MAX_SOURCE
                or "\x00" in source or not canonical_account(account)):
            raise ValueError("Invalid import request.")
        arguments += [source, account]
    elif operation == "attach":
        if source is not None or not canonical_account(account):
            raise ValueError("Invalid attachment request.")
        arguments.append(account)
    elif source is not None or account is not None:
        raise ValueError("Invalid wallet operation.")
    environment = {"HOME": str(Path.home())}
    state = os.environ.get("XDG_STATE_HOME", "")
    if os.path.isabs(state):
        environment["XDG_STATE_HOME"] = state
    unavailable = {"state": "unavailable"}
    try:
        result = subprocess.run(arguments, input=secret if secret is not None else b"",
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=environment,
                                cwd="/", timeout=150 if operation in ("import", "attach") else 40, check=False)
        if result.returncode or len(result.stdout) > 512:
            return unavailable
        data = json.loads(result.stdout)
    except (OSError, ValueError, RecursionError, subprocess.TimeoutExpired):
        return unavailable
    if data == {"state": "live_session"}:
        return data
    if operation in ("import", "attach"):
        return import_result(data, account)
    if operation == "inspect" and isinstance(data, dict) and data.get("state") == "attached_locked":
        return import_result(data, data.get("account_id"), attached=True)
    if operation == "inspect" and data == {"state": "absent"}:
        return data
    if (isinstance(data, dict) and set(data) == {"state", "address", "authenticated"}
            and data["state"] == "local_unfunded" and isinstance(data["address"], str)
            and ADDRESS.fullmatch(data["address"]) and data["authenticated"] is (operation == "create")):
        return data
    return unavailable


def import_result(data, account, *, attached=False):
    if not isinstance(data, dict):
        return {"state": "unavailable"}
    if data in ({"state": "rejected"}, {"state": "exists"}):
        return data
    if data in ({"state": "account_mismatch", "account_id": account}, {"state": "account_unavailable", "account_id": account}):
        return data
    expected = "attached_locked" if attached else "registered"
    if (set(data) == {"state", "address", "public_key", "account_id", "network"} and data["state"] == expected
            and canonical_account(account) and data["account_id"] == account and data["network"] == "hedera:mainnet"
            and isinstance(data["address"], str) and ADDRESS.fullmatch(data["address"])
            and isinstance(data["public_key"], str) and PUBLIC_KEY.fullmatch(data["public_key"])):
        return data
    return {"state": "unavailable"}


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


def confirm_import(parent, Gtk, raw_key=False):
    """Returns source, public account and a wipeable helper input buffer."""
    dialog = Gtk.Dialog(title="Import Hedera account", transient_for=parent, modal=True, destroy_with_parent=True)
    dialog.add_buttons("Cancel", Gtk.ResponseType.CANCEL, "Import and verify", Gtk.ResponseType.OK)
    dialog.set_default_response(Gtk.ResponseType.CANCEL)
    box = dialog.get_content_area()
    box.set_spacing(8)
    box.set_border_width(16)
    note = ("Enter the key locally. NograOS will verify the public key on Hedera Mainnet before it saves the "
            "encrypted key. Choose a new passphrase for this device." if raw_key else
            UNSUPPORTED + " The keystore must be in a folder only you can access.")
    box.add(Gtk.Label(label=note, xalign=0, wrap=True))
    fields = []
    material = ("ECDSA private key", True, RAW_KEY_BYTES + 2) if raw_key else ("Keystore file path", False, MAX_SOURCE)
    inputs = [material, ("Hedera account ID (0.0.x)", False, 64), ("Keystore passphrase", True, MAX_PASSPHRASE)]
    if raw_key:
        inputs.append(("Repeat passphrase", True, MAX_PASSPHRASE))
    for label, masked, limit in inputs:
        entry = Gtk.Entry(placeholder_text=label, visibility=not masked,
                          input_purpose=Gtk.InputPurpose.PASSWORD if masked else Gtk.InputPurpose.FREE_FORM)
        entry.get_accessible().set_name(label)
        entry.set_max_length(limit)
        box.add(entry)
        fields.append(entry)
    dialog.show_all()
    secret = bytearray()
    accepted = False
    try:
        if dialog.run() != Gtk.ResponseType.OK:
            return None
        source = None
        if raw_key:
            encoded = fields[0].get_text()
            secret.extend(encoded.removeprefix("0x").removeprefix("0X").encode("ascii"))
            if not RAW_KEY.fullmatch(secret):
                raise PassphraseError("Enter a 64-digit hexadecimal ECDSA private key.")
        else:
            source = fields[0].get_text().strip()
            if not os.path.isabs(source) or len(source) > MAX_SOURCE:
                raise PassphraseError("Enter the absolute path of the encrypted keystore file.")
        account = fields[1].get_text().strip()
        if not canonical_account(account):
            raise PassphraseError("Enter a canonical Hedera account ID such as 0.0.12345.")
        offset = len(secret)
        secret.extend(fields[2].get_text().encode("utf-8"))
        if not MIN_PASSPHRASE <= len(secret) - offset <= MAX_PASSPHRASE:
            raise PassphraseError("Use a passphrase between 12 and 1024 UTF-8 bytes.")
        if raw_key:
            repeat = bytearray(fields[3].get_text().encode("utf-8"))
            try:
                if memoryview(secret)[offset:] != repeat:
                    raise PassphraseError("Passphrases must match.")
            finally:
                wipe(repeat)
        accepted = True
        return source, account, secret
    finally:
        for entry in fields:
            entry.set_text("")
        dialog.destroy()
        if not accepted:
            wipe(secret)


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
    attach = Gtk.Button(label="Connect Hedera account")
    import_button = Gtk.Button(label="Restore encrypted wallet")
    attach.set_sensitive(False)
    import_button.set_sensitive(False)
    controls.pack_start(refresh, False, False, 0)
    controls.pack_start(create, False, False, 0)
    controls.pack_start(attach, False, False, 0)
    controls.pack_start(import_button, False, False, 0)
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
        import_enabled = (state in ("absent", "local_unfunded") or
                          (operation in ("import", "attach") and state not in ("registered", "exists", "live_session")))
        attach.set_sensitive(import_enabled)
        import_button.set_sensitive(import_enabled)
        face.hide()
        if state == "registered":
            status.set_text(f"Hedera account {result['account_id']} verified on Mainnet and encrypted on this device. The key is locked.")
            face.set_text(f"{result['address']}\n{result['public_key']}")
            face.show()
            create.set_sensitive(False)
        elif state == "attached_locked":
            status.set_text(f"Hedera Mainnet account {result['account_id']} is attached. The encrypted key stays locked.")
            face.set_text(result["address"])
            face.show()
        elif state == "account_mismatch":
            status.set_text(f"Account {result['account_id']} does not use this keystore's ECDSA secp256k1 key "
                            "(ED25519, threshold and key-list accounts are unsupported). Nothing was saved.")
        elif state == "account_unavailable":
            status.set_text(f"The mainnet mirror could not confirm account {result['account_id']}. Nothing was saved.")
        elif state == "rejected":
            status.set_text("The keystore or passphrase was not accepted. Nothing was saved. " + UNSUPPORTED)
        elif state == "exists":
            status.set_text("A Hedera account is already attached or another import is running. Existing keys are kept.")
            create.set_sensitive(False)
            import_button.set_sensitive(False)
        elif state == "local_unfunded":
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
        elif operation in ("import", "attach"):
            status.set_text("The account could not be attached. Check the keystore and local wallet storage.")
        else:
            status.set_text("The encrypted wallet or its local helper is unavailable.")
        return GLib.SOURCE_REMOVE

    def start(operation, secret=None, source=None, account=None):
        create.set_sensitive(False)
        attach.set_sensitive(False)
        import_button.set_sensitive(False)
        refresh.set_sensitive(False)
        status.set_text({"create": "Creating encrypted wallet…",
                         "import": "Importing keystore and verifying account on Hedera Mainnet…",
                         "attach": "Verifying account on Hedera Mainnet…"}.get(
                            operation, "Checking local wallet…"))

        def work():
            try:
                result = wallet_call(operation, secret, source, account)
            except ValueError:
                result = {"state": "rejected"}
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

    def request_import(button, raw_key=False):
        if not button.get_sensitive():
            return
        try:
            request = confirm_import(parent, Gtk, raw_key)
        except PassphraseError as exc:
            status.set_text(str(exc))
            return
        except UnicodeError:
            status.set_text("Use a valid UTF-8 passphrase.")
            return
        if request is not None:
            source, account, secret = request
            start("attach" if raw_key else "import", secret, source, account)

    parent.connect("destroy", close)
    refresh.connect("clicked", lambda _button: start("inspect"))
    create.connect("clicked", request_create)
    attach.connect("clicked", request_import, True)
    import_button.connect("clicked", request_import)
    start("inspect")
