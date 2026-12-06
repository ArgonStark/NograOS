"""Wallet and Identity views and the installed Market entry point."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat

from ens_registration_view import add_ens_registration
from native_style import brand_mark, style_window, styled
from treasury_view import add_treasury_preview
from wallet_view import add_local_wallet


EXTERNAL_VIEWS = {route: f"https://nograos.com/?view={route}" for route in ("market", "wallet", "identity")}
MARKET_DESKTOP_ID = "nogra-market.desktop"
WEB_RESPONSE = 1
PROFILE_LIMIT = 16384
ACCOUNT_ID = re.compile(r"0\.0\.[1-9][0-9]{0,18}")
ETH_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
NETWORKS = {"mainnet": "Hedera Mainnet", "testnet": "Hedera Testnet", "previewnet": "Hedera Previewnet"}
IDENTITY_PROOF = Path(__file__).with_name("identity-proof.json")


def profile_path(environ=None):
    environ = os.environ if environ is None else environ
    root = Path(environ.get("XDG_CONFIG_HOME", ""))
    if not root.is_absolute():
        root = Path(environ.get("HOME") or Path.home()) / ".config"
    return root / "nogra" / "public-profile.json"


def read_object(path):
    try:
        # A local configuration file must never block the desktop on an open pipe.
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "rb") as stream:
            mode = os.fstat(stream.fileno()).st_mode
            if not stat.S_ISREG(mode):
                return {}
            raw = stream.read(PROFILE_LIMIT + 1)
        if len(raw) > PROFILE_LIMIT:
            return {}
        value = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def wallet_details(profile):
    wallet = profile.get("wallet") if profile.get("schema") == "nogra.public-profile.v1" else None
    if isinstance(wallet, dict):
        network, account = wallet.get("network"), wallet.get("account_id")
        if isinstance(network, str) and network in NETWORKS and isinstance(account, str) and ACCOUNT_ID.fullmatch(account):
            return "Local configuration", [("Network", NETWORKS[network]), ("Public account", account)], (
                "Account ID is shown from the local profile. Balance and account ownership have not been verified here."
            )
    return "Wallet account unavailable", [], "The local profile has no public wallet account. Balance is unavailable."


def record_state(record):
    state = record.get("state") if isinstance(record, dict) else None
    if state == "present":
        return "Published at this block"
    if state == "absent":
        return "Absent at this block"
    return "Unknown"


def identity_details(proof):
    chain = proof.get("onchain")
    try:
        if (proof.get("schema") != "nograos.ens-explorer-proof/v1" or proof.get("name") != "nograos.eth"
                or proof.get("input") != "live" or chain["chain"]["chain_id"] != 1
                or chain["chain"]["network"] != "ethereum-mainnet"):
            raise ValueError
        block = chain["block"]
        number, address = block["number"], chain["address"]
        if (block["still_canonical"] is not True or not isinstance(number, str)
                or not re.fullmatch(r"[1-9][0-9]{0,19}", number)
                or type(block["timestamp_unix_s"]) is not int or block["timestamp_unix_s"] <= 0):
            raise ValueError
        observed = datetime.fromtimestamp(block["timestamp_unix_s"], timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        resolved = address.get("value")
        if address.get("state") != "present" or not isinstance(resolved, str) or not ETH_ADDRESS.fullmatch(resolved):
            resolved = "Unknown"
        return "Saved Mainnet observation", [
            ("ENS name", "nograos.eth"), ("Block", number), ("Observed", observed), ("Resolved address", resolved),
            ("Agent context", record_state(chain.get("agent_context"))),
            ("A2A endpoint", record_state(chain["endpoints"].get("a2a"))),
        ], "The bundled evidence records this block. Current identity records have not been checked here."
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError, OSError):
        return "Identity evidence unavailable", [], "The saved Mainnet record could not be read."


def launch_market(Gio, GLib):
    try:
        target = Gio.DesktopAppInfo.new(MARKET_DESKTOP_ID)
        return bool(target and target.launch([], None))
    except (TypeError, GLib.Error):
        # A missing desktop entry can cause PyGObject's constructor to raise TypeError.
        return False


def open_route(route, parent, Gtk, Gio, GLib, *, application=None):
    if route == "market":
        if launch_market(Gio, GLib):
            return
        title, state, rows = "Market", "Native Market unavailable", []
        note = "The installed NograOS Market application could not open."
    elif route == "wallet":
        title = "Wallet"
        state, rows, note = wallet_details(read_object(profile_path()))
    elif route == "identity":
        title = "Identity"
        state, rows, note = identity_details(read_object(IDENTITY_PROOF))
    else:
        return

    dialog = Gtk.Dialog(title=f"NograOS {title}", transient_for=parent, modal=parent is not None,
                        destroy_with_parent=parent is not None)
    if application is not None:
        application.add_window(dialog)
    dialog.set_default_size(800, 570)
    dialog.set_size_request(570, 360)
    style_window(dialog, Gtk)
    dialog.add_buttons("Close", Gtk.ResponseType.CLOSE, "Open public website", WEB_RESPONSE)
    dialog.set_default_response(Gtk.ResponseType.CLOSE)
    body = dialog.get_content_area()
    body.set_spacing(12)
    body.set_border_width(14)
    content = Gtk.Box(spacing=14)
    body.pack_start(content, True, True, 0)
    stack = Gtk.Stack()
    stack.set_transition_type(Gtk.StackTransitionType.CROSSFADE)
    stack.set_vhomogeneous(False)
    stack.set_hhomogeneous(False)
    if route in ("wallet", "identity"):
        side = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8), "nogra-sidebar")
        side.set_size_request(155, -1)
        mark = styled(Gtk.Box(spacing=8), "nogra-brand-header")
        mark.pack_start(brand_mark(Gtk, 23), False, False, 0)
        mark.pack_start(styled(Gtk.Label(label="NograOS", xalign=0), "nogra-brand"), False, False, 0)
        side.pack_start(mark, False, False, 0)
        nav = styled(Gtk.StackSidebar(stack=stack), "nogra-section-nav")
        nav.get_accessible().set_name(f"{title} sections")
        side.pack_start(nav, True, True, 0)
        content.pack_start(side, False, False, 0)
    content.pack_start(stack, True, True, 0)

    def page(identifier, name, heading):
        area = Gtk.ScrolledWindow()
        area.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        column = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=11)
        area.add(column)
        column.pack_start(styled(Gtk.Label(label=heading, xalign=0), "nogra-heading"), False, False, 0)
        stack.add_titled(area, identifier, name)
        return column

    overview = page("overview", "Overview", title)
    card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=9), "nogra-panel")
    overview.pack_start(card, False, False, 0)
    card.pack_start(styled(Gtk.Label(label=state, xalign=0, wrap=True), "nogra-section-title"), False, False, 0)
    if rows:
        grid = Gtk.Grid(column_spacing=12, row_spacing=6)
        for index, (name, value) in enumerate(rows):
            grid.attach(styled(Gtk.Label(label=name, xalign=0), "nogra-muted"), 0, index, 1, 1)
            field = Gtk.Label(label=value, xalign=0, selectable=True, wrap=True)
            field.set_max_width_chars(40)
            grid.attach(field, 1, index, 1, 1)
        card.pack_start(grid, False, False, 0)
    description = styled(Gtk.Label(label=note, xalign=0, wrap=True, max_width_chars=58), "nogra-muted")
    card.pack_start(description, False, False, 0)
    if route == "wallet":
        account = page("account", "Accounts", "Wallet accounts")
        add_local_wallet(dialog, account, Gtk, GLib)
        treasury = page("treasury", "Treasury", "Treasury policy")
        configured_account = dict(rows).get("Public account", "")
        add_treasury_preview(dialog, treasury, Gtk, GLib, configured_account)
    if route == "identity":
        identity = page("ens-tools", "ENS tools", "Ethereum Name Service")
        add_ens_registration(dialog, identity, Gtk, GLib)
    error = Gtk.Label(label="A web browser could not be opened.", xalign=0, wrap=True)
    error.set_no_show_all(True)
    body.pack_start(error, False, False, 0)

    def respond(_dialog, response):
        if response != WEB_RESPONSE:
            dialog.destroy()
            return
        try:
            if Gio.AppInfo.launch_default_for_uri(EXTERNAL_VIEWS[route], None):
                return
        except GLib.Error:
            pass
        error.show()

    dialog.connect("response", respond)
    dialog.show_all()
