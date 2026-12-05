"""Read-only Ethereum Mainnet registration preflight in the GNOME owner session."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
from threading import Thread
import time

from native_style import brand_mark, style_window, styled
from wallet_view import wallet_call


NODE = "/usr/bin/node"
BRIDGE = Path(__file__).with_name("native-ens-registration.mjs")
REGISTRAR = "0xd6d8369e55c94ae8afa714e6cf7ab5be54d5cc81"
USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
HASH = re.compile(r"0x[0-9a-fA-F]{64}")
UINT = re.compile(r"0|[1-9][0-9]{0,77}")
MESSAGES = {
    "invalid_request": "Check the name, public EVM address, and term.",
    "invalid_name": "Enter a normalized .eth name with a label of at least three characters.",
    "invalid_owner": "Enter a valid non-zero public EVM address.",
    "invalid_term": "The term must meet the registrar's minimum duration.",
    "wrong_network": "The RPC did not confirm Ethereum Mainnet (chain ID 1).",
    "registrar_unverified": "The Mainnet registrar and commitment rules could not be verified.",
    "price_unavailable": "The registrar did not return a verified USDC quote.",
    "block_moved": "The observed block changed. Check the name again.",
    "stale_observation": "The observation is stale. Check the name again.",
    "rpc_unavailable": "The Ethereum read is unavailable. Try again.",
}


def integer(value):
    return int(value) if isinstance(value, str) and UINT.fullmatch(value) else None


def checked_result(report, name, owner, years, now):
    if not isinstance(report, dict):
        return {"error": "rpc_unavailable"}
    if set(report) == {"error"} and isinstance(report["error"], str) and report["error"] in MESSAGES:
        return report
    if (type(report.get("chain_id")) is not int or report["chain_id"] != 1
            or report.get("registrar") != REGISTRAR
            or type(report.get("payment_decimals")) is not int or report["payment_decimals"] != 6
            or not isinstance(report.get("payment_token"), str) or report["payment_token"].lower() != USDC
            or report.get("name") != name or not isinstance(report.get("owner"), str)
            or not ADDRESS.fullmatch(report["owner"]) or report["owner"].lower() != owner.lower()
            or integer(report.get("duration_seconds")) != years * 31536000):
        return {"error": "rpc_unavailable"}
    block, block_hash = integer(report.get("block")), report.get("block_hash")
    if not block or not isinstance(block_hash, str) or not HASH.fullmatch(block_hash):
        return {"error": "rpc_unavailable"}
    expiry = integer(report.get("valid_until_unix_s"))
    if expiry is None or not now < expiry <= now + 120:
        return {"error": "stale_observation"}
    age_min = integer(report.get("minimum_commitment_age_seconds"))
    age_max = integer(report.get("maximum_commitment_age_seconds"))
    if not age_min or age_max is None or age_max <= age_min:
        return {"error": "registrar_unverified"}
    state, price = report.get("state"), report.get("price")
    if state == "unavailable" and price is None:
        return report
    if state != "available" or not isinstance(price, dict) or set(price) != {"base", "premium", "total"}:
        return {"error": "rpc_unavailable"}
    base, premium, total = (integer(price[key]) for key in ("base", "premium", "total"))
    if base is None or premium is None or total != base + premium:
        return {"error": "price_unavailable"}
    return report


def preflight_call(name, owner, years):
    if not isinstance(name, str) or not 1 <= len(name.encode("utf-8")) <= 255:
        return {"error": "invalid_name"}
    if not isinstance(owner, str) or not ADDRESS.fullmatch(owner) or int(owner, 16) == 0:
        return {"error": "invalid_owner"}
    if type(years) is not int or not 1 <= years <= 10:
        return {"error": "invalid_term"}
    try:
        job = subprocess.run(
            [NODE, str(BRIDGE)], input=json.dumps({"name": name, "owner": owner, "years": years}).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={"HOME": str(Path.home())},
            cwd="/", timeout=18, check=False,
        )
        if job.returncode or len(job.stdout) > 4096:
            return {"error": "rpc_unavailable"}
        report = json.loads(job.stdout)
        return checked_result(report, name, owner, years, int(time.time()))
    except (OSError, ValueError, RecursionError, subprocess.TimeoutExpired):
        return {"error": "rpc_unavailable"}


def usdc(units):
    whole, fraction = divmod(int(units), 1_000_000)
    return f"{whole:,}.{fraction:06d}".rstrip("0").rstrip(".") + " USDC"


def result_text(report):
    if "error" in report:
        return MESSAGES[report["error"]]
    if report["state"] == "unavailable":
        return f"{report['name']} is unavailable for new registration at block {report['block']}."
    price = report["price"]
    ends = datetime.fromtimestamp(int(report["valid_until_unix_s"]), timezone.utc).strftime("%H:%M:%S UTC")
    return (
        f"{report['name']} was available at block {report['block']}.\n"
        f"Recipient  {report['owner']}\n"
        f"Registration  {usdc(price['base'])} · Premium  {usdc(price['premium'])}\n"
        f"Total  {usdc(price['total'])} · Recheck by {ends}\n\n"
        f"Future reveal window  At least {report['minimum_commitment_age_seconds']} seconds and before "
        f"{report['maximum_commitment_age_seconds']} seconds after the confirmed commitment.\n"
        "Next, verify your public recipient and arrange USDC for the price and ETH for fees. "
        "Commit and reveal require separate owner confirmation. Recheck the price and allowance before the reveal."
    )


def add_ens_registration(parent, body, Gtk, GLib):
    action = Gtk.Button.new_with_label("Check a new .eth name")
    action.set_halign(Gtk.Align.START)
    body.pack_start(action, False, False, 0)
    action.connect("clicked", lambda _button: open_preflight(parent, Gtk, GLib))


def open_preflight(parent, Gtk, GLib):
    dialog = Gtk.Dialog(title="NograOS ENS registration", transient_for=parent, modal=True, destroy_with_parent=True)
    dialog.set_default_size(600, 500)
    style_window(dialog, Gtk)
    dialog.add_button("Close", Gtk.ResponseType.CLOSE)
    body = dialog.get_content_area()
    scroll = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER)
    body.pack_start(scroll, True, True, 0)
    column = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=18)
    scroll.add(column)

    heading = styled(Gtk.Box(spacing=10), "nogra-brand-header")
    heading.pack_start(brand_mark(Gtk, 29), False, False, 0)
    heading.pack_start(styled(Gtk.Label(label="Check a new .eth name", xalign=0), "nogra-heading"), True, True, 0)
    column.pack_start(heading, False, False, 0)

    def label(text, style="nogra-muted"):
        return styled(Gtk.Label(label=text, xalign=0, wrap=True, selectable=True), style)

    column.pack_start(label("Ethereum Mainnet · Chain ID 1 · ENSv2 · USDC", "nogra-section-title"), False, False, 0)
    column.pack_start(label(f"Registrar  {REGISTRAR}"), False, False, 0)
    column.pack_start(label(f"Payment token  {USDC}"), False, False, 0)
    column.pack_start(label("The availability check uses a public Ethereum RPC. Your recipient address stays local."),
                      False, False, 0)

    name = Gtk.Entry(placeholder_text="example.eth", max_length=253)
    owner = Gtk.Entry(placeholder_text="0x…", max_length=42)
    years = Gtk.SpinButton.new_with_range(1, 10, 1)
    form = Gtk.Grid(column_spacing=12, row_spacing=8)
    for index, (field, widget) in enumerate((("ENS name", name), ("Public recipient address", owner), ("Years", years))):
        widget.get_accessible().set_name(field)
        widget.set_hexpand(True)
        form.attach(label(field), 0, index, 1, 1)
        form.attach(widget, 1, index, 1, 1)
    column.pack_start(form, False, False, 0)
    actions = Gtk.Box(spacing=8)
    use_wallet = Gtk.Button.new_with_label("Use local Wallet address")
    check = styled(Gtk.Button.new_with_label("Check availability and price"), "nogra-primary")
    actions.pack_start(use_wallet, False, False, 0)
    actions.pack_start(check, False, False, 0)
    column.pack_start(actions, False, False, 0)
    panel = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8), "nogra-status-card")
    result = label("Choose a name and confirm its public recipient address.")
    result.get_accessible().set_name("Registration readiness")
    panel.pack_start(result, False, False, 0)
    column.pack_start(panel, True, True, 0)

    closed = False
    expiry = None
    controls = (name, owner, years, use_wallet, check)

    def clear_expiry():
        nonlocal expiry
        if expiry is not None:
            GLib.source_remove(expiry)
            expiry = None

    def edited(*_args):
        clear_expiry()
        result.set_text("Run a new check with these registration details.")

    def expire():
        nonlocal expiry
        expiry = None
        result.set_text(MESSAGES["stale_observation"])
        return GLib.SOURCE_REMOVE

    def show_report(report):
        nonlocal expiry
        result.set_text(result_text(report))
        if "error" not in report:
            remaining = int(report["valid_until_unix_s"]) - time.time()
            if remaining <= 0:
                expire()
            else:
                expiry = GLib.timeout_add(max(1, int(remaining * 1000)), expire)

    def load(operation, display, busy):
        clear_expiry()
        for control in controls:
            control.set_sensitive(False)
        result.set_text(busy)

        def finish(data):
            if not closed:
                for control in controls:
                    control.set_sensitive(True)
                display(data)
            return GLib.SOURCE_REMOVE

        def work():
            data = operation()
            GLib.idle_add(finish, data)

        Thread(target=work, daemon=True).start()

    def select_address(data):
        if data.get("state") == "local_unfunded":
            owner.set_text(data["address"])
            result.set_text("Public address loaded from the local Wallet. Confirm it before checking the name.")
        else:
            result.set_text("No public local Wallet address is available. Enter one manually.")

    def check_request(_button):
        selected = name.get_text().strip(), owner.get_text().strip(), years.get_value_as_int()
        load(lambda: preflight_call(*selected), show_report, "Reading the Mainnet registrar…")

    def destroy(_dialog):
        nonlocal closed
        closed = True
        clear_expiry()

    name.connect("changed", edited)
    owner.connect("changed", edited)
    years.connect("value-changed", edited)
    use_wallet.connect("clicked", lambda _button: load(lambda: wallet_call("inspect"), select_address, "Reading the public Wallet address…"))
    check.connect("clicked", check_request)
    dialog.connect("response", lambda _dialog, _response: dialog.destroy())
    dialog.connect("destroy", destroy)
    dialog.show_all()
