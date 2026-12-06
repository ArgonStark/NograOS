"""Native Treasury decisions and owner-approved Hedera swaps."""
from decimal import Decimal
import json
import os
from pathlib import Path
import re
import subprocess
import time
from threading import Thread

from native_style import styled
from wallet_view import wallet_call, wipe


BRIDGE = Path(__file__).with_name("native-treasury-preview.mjs")
TRANSACTION_BRIDGE = Path(__file__).with_name("native-treasury-transaction.mjs")
EVIDENCE_ID = re.compile(r"[0-9a-f]{64}")
HASHSCAN = re.compile(r"https://hashscan\.io/mainnet/transaction/[0-9]+\.[0-9]{9}")
ERRORS = {
    "no_saved_decision": "This wallet has no saved Treasury transaction.",
    "decision_already_used": "This decision was already used. Check its receipt.",
    "execution_in_progress": "This decision is already being processed. Check its receipt after submission.",
    "installed_system_required": "Open Treasury after installing NograOS to submit a transaction.",
    "payer_signature_missing": "Hedera Mirror could not verify the payer signature. Check the saved transaction.",
    "swap_deadline_passed": "The swap window expired. Run a fresh decision.",
    "wallet_or_submission_unavailable": "Could not complete the swap. Check the wallet and the saved receipt.",
}

MACHINE_ACCOUNT = re.compile(r"0\.0\.[1-9][0-9]{0,18}", re.ASCII)
AMOUNT = re.compile(r"(?:0|[1-9][0-9]{0,10})(?:\.[0-9]{1,8})?", re.ASCII)


def helper_environment():
    environment = {"HOME": str(Path.home())}
    state = os.environ.get("XDG_STATE_HOME", "")
    if os.path.isabs(state):
        environment["XDG_STATE_HOME"] = state
    return environment


def tinybar(value):
    if not AMOUNT.fullmatch(value):
        raise ValueError("Enter a HBAR budget with at most eight decimal places.")
    return str(int(Decimal(value) * 100_000_000))


def preview(account, budget):
    if not MACHINE_ACCOUNT.fullmatch(account):
        raise ValueError("Enter an account ID such as 0.0.1234.")
    budget_atomic = tinybar(budget)
    try:
        proc = subprocess.run(
            ["/usr/bin/node", str(BRIDGE), account, budget_atomic],
            capture_output=True, check=True, text=True, timeout=30, env=helper_environment(), cwd='/',
        )
        evidence = json.loads(proc.stdout)
        report = evidence["report"]
        if (report["kind"] != "treasury_agent_decision_v1" or report["source"] != "mainnet_read_only"
                or not EVIDENCE_ID.fullmatch(evidence["evidence_sha256"])):
            raise ValueError()
        return evidence
    except subprocess.CalledProcessError as error:
        if error.stderr == "Budget must exceed the configured network fee ceiling.\n":
            raise ValueError(error.stderr.strip()) from None
        raise ValueError("The Mainnet Treasury preview is unavailable.") from None
    except (subprocess.SubprocessError, OSError, TypeError, KeyError, ValueError):
        raise ValueError("The Mainnet Treasury preview is unavailable.") from None


def decimal_amount(value, places):
    return format(Decimal(value).scaleb(-places).normalize(), "f")


def report_text(report):
    decision = "Hold" if report["decision"] == "hold" else "Swap proposal"
    block = report.get("block") or {}
    lines = [f"Decision: {decision}"]
    if block.get("number") is not None:
        lines.append(f"Hedera Mainnet block {block['number']}")
    for option in report["options"]:
        name = option["option"]
        if name in ("saucerswap_v1_hbar_to_usdc", "saucerswap_v2_hbar_to_usdc"):
            version = "V1" if name == "saucerswap_v1_hbar_to_usdc" else "V2"
            name = f"SaucerSwap {version} · {decimal_amount(option['amount_in_tinybar'], 8)} HBAR → USDC"
        elif name == "bonzo_supply_hbar":
            name = "Bonzo Lend · HBAR supply"
        elif name == "hold":
            name = "Hold HBAR"
        reasons = ", ".join(reason.replace("_", " ") for reason in option["reasons"])
        lines.append(f"{name} · {option['status'].replace('_', ' ')}")
        lines.append(reasons)
        estimate = option.get("estimate")
        if estimate and "minimum_out_usdc_atomic" in estimate:
            minimum = decimal_amount(estimate["minimum_out_usdc_atomic"], 6)
            limits = f"Minimum output {minimum} USDC"
            if "maximum_total_debit_tinybar" in estimate:
                debit = decimal_amount(estimate["maximum_total_debit_tinybar"], 8)
                limits += f" · Maximum debit {debit} HBAR"
            lines.append(limits)
    return "\n".join(lines)


def transaction_call(operation, packet=None, evidence_id=None):
    if operation == "execute" and isinstance(packet, bytearray) and evidence_id is None:
        arguments = [operation]
    elif operation == "receipt" and packet is None and (evidence_id == "latest" or EVIDENCE_ID.fullmatch(evidence_id or "")):
        arguments = [operation, evidence_id]
    else:
        raise ValueError("Invalid Treasury request.")
    try:
        proc = subprocess.run(
            ["/usr/bin/node", str(TRANSACTION_BRIDGE), *arguments], input=packet,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=helper_environment(), cwd="/", timeout=140, check=False,
        )
        if len(proc.stdout) > 24 * 1024:
            raise ValueError()
        data = json.loads(proc.stdout)
        if not isinstance(data, dict):
            raise ValueError()
    except subprocess.TimeoutExpired:
        raise ValueError("Submission status is unconfirmed. Check the saved receipt before another decision.") from None
    except (OSError, ValueError):
        raise ValueError("The installed Treasury transaction helper is unavailable.") from None
    if proc.returncode:
        raise ValueError(ERRORS.get(data.get("error"), "Treasury stopped before confirming a transaction."))
    expected = "nogra_native_treasury_submission_v1" if operation == "execute" else "treasury_reconciliation_v1"
    if (data.get("kind") != expected or not isinstance(data.get("status"), str)
            or not EVIDENCE_ID.fullmatch(data.get("evidence_sha256", ""))):
        raise ValueError("The Treasury transaction response is invalid.")
    return data


def confirm_swap(parent, Gtk, evidence):
    report = evidence["report"]
    intent = report["intent"]
    phrase = "SWAP " + report["intent_sha256"][:12]
    dialog = Gtk.Dialog(title="Approve Hedera Mainnet swap", transient_for=parent, modal=True, destroy_with_parent=True)
    dialog.add_buttons("Cancel", Gtk.ResponseType.CANCEL, "Sign and submit", Gtk.ResponseType.OK)
    dialog.set_default_response(Gtk.ResponseType.CANCEL)
    box = dialog.get_content_area()
    box.set_spacing(8)
    box.set_border_width(16)
    maximum = decimal_amount(intent["maximum_total_debit_tinybar"], 8)
    minimum = decimal_amount(intent["minimum_out_usdc_atomic"], 6)
    amount = decimal_amount(intent["amount_in_tinybar"], 8)
    fee = decimal_amount(intent["maximum_network_fee_tinybar"], 8)
    daily = decimal_amount(report["operator_policy"]["max_total_debit_tinybar"], 8)
    box.add(Gtk.Label(label=f"Swap {amount} HBAR for at least {minimum} USDC on SaucerSwap.\n"
                      f"Maximum debit {maximum} HBAR, including up to {fee} HBAR in fees.\n"
                      f"Treasury daily ceiling {daily} HBAR.\n"
                      f"From {intent['payer_account']} to {intent['recipient_evm']} on Hedera Mainnet.",
                      xalign=0, wrap=True, max_width_chars=62))
    box.add(Gtk.Label(label=f"Type {phrase} to authorize one Mainnet transaction.", xalign=0, wrap=True))
    confirmation = Gtk.Entry(max_length=len(phrase))
    confirmation.get_accessible().set_name("Typed transaction approval")
    passphrase = Gtk.Entry(placeholder_text="Local wallet passphrase", visibility=False, max_length=1024,
                           input_purpose=Gtk.InputPurpose.PASSWORD)
    passphrase.get_accessible().set_name("Local wallet passphrase")
    box.add(confirmation)
    box.add(passphrase)
    dialog.show_all()
    secret = bytearray()
    try:
        if dialog.run() != Gtk.ResponseType.OK:
            return None
        if confirmation.get_text() != phrase:
            raise ValueError("Type the displayed approval phrase to continue.")
        secret.extend(passphrase.get_text().encode("utf-8"))
        if not 12 <= len(secret) <= 1024:
            raise ValueError("Enter the wallet passphrase used when attaching the account.")
        packet = bytearray(json.dumps({"evidence": evidence, "consent": phrase}, separators=(",", ":"), ensure_ascii=True).encode())
        packet.extend(b"\n")
        packet.extend(secret)
        return packet
    finally:
        confirmation.set_text("")
        passphrase.set_text("")
        wipe(secret)
        dialog.destroy()


def receipt_text(record):
    status = record["status"]
    if status == "UNKNOWN":
        return f"Submission unconfirmed · {record.get('transaction_id', '')}\nCheck the saved receipt before another decision."
    if status == "EXPIRED_BEFORE_SUBMISSION":
        return "The signing window expired before dispatch. Run a fresh decision."
    if status == "reconciled":
        receipt = record["receipt"]
        debit = decimal_amount(receipt["hbar_debited_tinybar"], 8)
        received = decimal_amount(receipt["usdc_received_atomic"], 6)
        return f"Reconciled on Hedera Mainnet · {debit} HBAR debited · {received} USDC received"
    label = "SDK receipt" if record["kind"] == "nogra_native_treasury_submission_v1" else "Mirror reconciliation"
    return f"{label} · {status.replace('_', ' ')} · {record.get('transaction_id', '')}"


def leader_observation():
    try:
        proc = subprocess.run(
            ["/usr/bin/node", str(Path(__file__).with_name("leader-treasury-observation.mjs"))],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=3,
            env={"HOME": str(Path.home())}, cwd="/",
        )
        if len(proc.stdout) <= 2048:
            result = json.loads(proc.stdout)
            if isinstance(result, dict):
                return result
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return {"state": "invalid"}


def leader_observation_text(result, now_ms):
    if result.get("state") == "missing":
        return "No local Leader observation is available."
    if result.get("state") != "verified":
        return "The local Leader observation could not be verified."
    freshness = "Expired" if now_ms >= result["expires"] else "Current"
    decision = "Hold" if result["decision"] == "hold" else "Swap proposal"
    lines = [f"{freshness} · {decision} · Observed account {result['account']}",
             f"Hedera Mainnet block {result['block']} · {result['as_of']}"]
    if result["reasons"]:
        lines.append(" · ".join(result["reasons"]))
    return "\n".join(lines)


def add_leader_observation(body, Gtk, GLib):
    card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8), "nogra-panel")
    body.pack_start(card, False, False, 0)
    card.pack_start(styled(Gtk.Label(label="Latest Leader Treasury observation", xalign=0),
                           "nogra-section-title"), False, False, 0)
    label = Gtk.Label(label="Reading local observation…", xalign=0, wrap=True, selectable=True)
    label.get_accessible().set_name("Read-only Leader Treasury observation")
    card.pack_start(label, False, False, 0)
    current = None
    pending = False
    next_read = 0
    timer = None

    def tick():
        nonlocal pending, next_read
        if current:
            message = leader_observation_text(current, int(time.time() * 1000))
            if label.get_text() != message:
                label.set_text(message)
        if not pending and time.monotonic() >= next_read:
            pending = True
            next_read = time.monotonic() + 10

            def read():
                result = leader_observation()

                def finish():
                    nonlocal current, pending
                    pending = False
                    current = result
                    if label.get_mapped():
                        label.set_text(leader_observation_text(result, int(time.time() * 1000)))
                        label.set_tooltip_text(result.get("digest"))
                    return False

                GLib.idle_add(finish)

            Thread(target=read, daemon=True).start()
        return True

    def mapped(_card):
        nonlocal timer, next_read
        next_read = 0
        tick()
        timer = GLib.timeout_add_seconds(1, tick)

    def unmapped(_card):
        nonlocal timer
        if timer is not None:
            GLib.source_remove(timer)
            timer = None

    card.connect("map", mapped)
    card.connect("unmap", unmapped)


def add_treasury_preview(parent, body, Gtk, GLib, account_id=""):
    add_leader_observation(body, Gtk, GLib)
    card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8), "nogra-panel")
    body.pack_start(card, False, False, 0)
    card.pack_start(styled(Gtk.Label(label="Treasury", xalign=0), "nogra-section-title"), False, False, 0)
    fields = Gtk.Box(spacing=8)
    account = Gtk.Entry(placeholder_text="Hedera account ID", max_length=24, text=account_id)
    account.get_accessible().set_name("Hedera account ID")
    budget = Gtk.Entry(placeholder_text="Budget in HBAR", max_length=21)
    budget.get_accessible().set_name("Maximum debit in HBAR")
    button = Gtk.Button(label="Preview decision")
    fields.pack_start(account, True, True, 0)
    fields.pack_start(budget, True, True, 0)
    fields.pack_start(button, False, False, 0)
    card.pack_start(fields, False, False, 0)
    status = Gtk.Label(xalign=0, wrap=True, selectable=True)
    status.get_accessible().set_name("Treasury decision")
    card.pack_start(status, False, False, 0)
    actions = Gtk.Box(spacing=8)
    execute = styled(Gtk.Button(label="Review Mainnet swap…"), "nogra-primary")
    check = Gtk.Button(label="Check saved receipt")
    link = Gtk.LinkButton(label="View HashScan receipt", uri="https://hashscan.io/mainnet")
    link.set_no_show_all(True)
    for item in (execute, check, link):
        actions.pack_start(item, False, False, 0)
    card.pack_start(actions, False, False, 0)

    available = TRANSACTION_BRIDGE.is_file()
    evidence = None
    last_id = None
    execute.set_sensitive(False)
    check.set_sensitive(available)

    def inputs_changed(_entry):
        nonlocal evidence
        evidence = None
        execute.set_sensitive(False)

    def run(message, operation, finish):
        button.set_sensitive(False)
        execute.set_sensitive(False)
        check.set_sensitive(False)
        status.set_text(message)
        link.hide()

        def work():
            try:
                result = operation()
            except (KeyError, TypeError, ValueError, ArithmeticError) as error:
                result = str(error) if type(error) is ValueError else "Treasury data unavailable."

            def update():
                if parent.get_visible():
                    button.set_sensitive(True)
                    check.set_sensitive(available)
                    if isinstance(result, str):
                        status.set_text(result)
                    else:
                        finish(result)
                return False

            GLib.idle_add(update)

        Thread(target=work, daemon=True).start()

    def inspect(_button):
        nonlocal evidence
        evidence = None
        values = account.get_text().strip(), budget.get_text().strip()

        def read():
            latest = preview(*values)
            attached = wallet_call("inspect") if available else {}
            can_swap = (attached.get("state") == "attached_locked" and attached.get("account_id") == values[0]
                        and latest["report"].get("decision") == "proposal")
            return latest, can_swap, report_text(latest["report"])

        def finish(result):
            nonlocal evidence
            latest, can_swap, description = result
            status.set_text(description)
            if can_swap and values == (account.get_text().strip(), budget.get_text().strip()):
                evidence = latest
                execute.set_sensitive(True)

        run("Reading Hedera Mainnet…", read, finish)

    def send(_button):
        nonlocal evidence, last_id
        if evidence is None or not available:
            return
        try:
            packet = confirm_swap(parent, Gtk, evidence)
        except (ValueError, KeyError) as error:
            status.set_text(str(error))
            return
        if packet is None:
            return
        last_id = evidence["evidence_sha256"]
        evidence = None

        def submit():
            try:
                return transaction_call("execute", packet)
            finally:
                wipe(packet)

        run("Refreshing the quote, simulating, signing and submitting…", submit, show_receipt)

    def show_receipt(record):
        status.set_text(receipt_text(record))
        target = record.get("hashscan", "")
        if isinstance(target, str) and HASHSCAN.fullmatch(target):
            link.set_uri(target)
            link.show()

    def receipt(_button):
        run("Checking the saved transaction against Hedera Mirror…",
            lambda: transaction_call("receipt", evidence_id=last_id or "latest"), show_receipt)

    account.connect("changed", inputs_changed)
    budget.connect("changed", inputs_changed)
    button.connect("clicked", inspect)
    execute.connect("clicked", send)
    check.connect("clicked", receipt)
