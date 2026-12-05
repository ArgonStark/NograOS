"""Native read-only Treasury preview backed by the Hedera decision engine."""
from decimal import Decimal
import json
from pathlib import Path
import re
import subprocess
from threading import Thread

from native_style import styled


BRIDGE = Path(__file__).with_name("native-treasury-preview.mjs")
MACHINE_ACCOUNT = re.compile(r"0\.0\.[1-9][0-9]{0,18}", re.ASCII)
AMOUNT = re.compile(r"(?:0|[1-9][0-9]{0,10})(?:\.[0-9]{1,8})?", re.ASCII)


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
            capture_output=True, check=True, text=True, timeout=30,
        )
        report = json.loads(proc.stdout)["report"]
        if report["kind"] != "treasury_agent_decision_v1" or report["source"] != "mainnet_read_only":
            raise ValueError()
        return report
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
        if name == "saucerswap_v1_hbar_to_usdc":
            name = f"SaucerSwap · {decimal_amount(option['amount_in_tinybar'], 8)} HBAR → USDC"
        elif name == "bonzo_supply_hbar":
            name = "Bonzo Lend · HBAR supply"
        else:
            name = "Hold HBAR"
        reasons = ", ".join(reason.replace("_", " ") for reason in option["reasons"])
        lines.append(f"{name} · {option['status'].replace('_', ' ')}")
        lines.append(reasons)
        if estimate := option.get("estimate"):
            minimum = decimal_amount(estimate["minimum_out_usdc_atomic"], 6)
            debit = decimal_amount(estimate["maximum_total_debit_tinybar"], 8)
            lines.append(f"Minimum output {minimum} USDC · Maximum debit {debit} HBAR")
    return "\n".join(lines)


def add_treasury_preview(parent, body, Gtk, GLib, account_id=""):
    card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8), "nogra-panel")
    body.pack_start(card, False, False, 0)
    card.pack_start(styled(Gtk.Label(label="Treasury", xalign=0), "nogra-section-title"), False, False, 0)
    hint = Gtk.Label(label="Compare Hold, SaucerSwap and Bonzo using live Mainnet data.", xalign=0, wrap=True)
    card.pack_start(hint, False, False, 0)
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

    def start(_button):
        values = account.get_text().strip(), budget.get_text().strip()
        button.set_sensitive(False)
        status.set_text("Reading Hedera Mainnet…")

        def worker():
            try:
                output = report_text(preview(*values))
            except (KeyError, TypeError, ValueError, ArithmeticError) as error:
                output = str(error) if type(error) is ValueError else "Treasury decision data unavailable."

            def finish():
                if parent.get_visible():
                    status.set_text(output)
                    button.set_sensitive(True)
                return False

            GLib.idle_add(finish)

        Thread(target=worker, daemon=True).start()

    button.connect("clicked", start)
