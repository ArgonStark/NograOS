#!/usr/bin/env python3
"""Boot a live ISO in a diskless VM and save serial and graphical evidence."""
import argparse
import json
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time


def qmp_command(qmp_path, command):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(10)
        connection.connect(str(qmp_path))
        with connection.makefile("rwb") as stream:
            greeting = json.loads(stream.readline())
            if "QMP" not in greeting:
                raise RuntimeError("Missing QEMU monitor greeting")
            for request in [{"execute": "qmp_capabilities"}, command]:
                stream.write(json.dumps(request).encode() + b"\n")
                stream.flush()
                while True:
                    message = json.loads(stream.readline())
                    if "error" in message:
                        raise RuntimeError(message["error"])
                    if "return" in message:
                        break


def open_mission_control(qmp, serial, out):
    """Use GNOME's Run Command dialog to activate the installed desktop file."""
    def press(*keys):
        qmp_command(qmp, {"execute": "send-key", "arguments": {
            "keys": [{"type": "qcode", "data": key} for key in keys], "hold-time": 40}})
        time.sleep(0.09)

    offset = serial.stat().st_size
    press("alt", "f2")
    time.sleep(1)
    for char in "gtk-launch nogra-mission-control":
        press({"-": "minus", " ": "spc"}.get(char, char))
    press("ret")
    until = time.monotonic() + 90
    while time.monotonic() < until:
        with serial.open("rb") as stream:
            stream.seek(offset)
            recent = stream.read()
        if b"GET /assets/" in recent and b'GET /api/orders/sample-001/snapshot HTTP/1.1" 200' in recent:
            time.sleep(2)
            qmp_command(qmp, {"execute": "screendump", "arguments": {
                "filename": str(out / "mission-control.ppm")}})
            return
        time.sleep(1)
    qmp_command(qmp, {"execute": "screendump", "arguments": {"filename": str(out / "launch-timeout.ppm")}})
    raise TimeoutError("The desktop launcher did not load the sample order in its browser")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("iso", type=Path)
    parser.add_argument("output", type=Path, help="new directory for boot evidence")
    parser.add_argument("--uefi", nargs=2, type=Path, metavar=("CODE", "VARS"),
                        help="OVMF code image and matching blank variable store")
    parser.add_argument("--launch", action="store_true", help="open Mission Control from the GNOME session")
    parser.add_argument("--wait-for-menu-default", action="store_true",
                        help="leave the boot menu untouched to test its automatic default")
    args = parser.parse_args()
    iso = args.iso.resolve(strict=True)
    out = args.output.resolve()
    out.mkdir()
    serial = out / "serial.log"
    markers = (b"NOGRA_DEMO_QUOTE_READY", b"NOGRA_MISSION_CONTROL_READY")
    with tempfile.TemporaryDirectory() as tmp, (out / "qemu.log").open("wb") as log:
        qmp = Path(tmp) / "monitor.sock"
        firmware = []
        if args.uefi:
            code, template = args.uefi
            variables = Path(tmp) / "vars.fd"
            shutil.copyfile(template, variables)
            code_path = str(code.resolve(strict=True)).replace(",", ",,")
            firmware = ["-drive", f"if=pflash,unit=0,format=raw,readonly=on,file={code_path}",
                        "-drive", f"if=pflash,unit=1,format=raw,file={variables}"]
        vm = subprocess.Popen([
            "qemu-system-x86_64", "-machine", "accel=kvm:tcg", "-m", "4096", "-vga", "virtio",
            *firmware, "-smp", "2", "-boot", "order=d", "-cdrom", str(iso), "-nic", "none",
            "-no-reboot", "-display", "none", "-serial", f"file:{serial}",
            "-qmp", f"unix:{qmp},server=on,wait=off",
        ], stdout=log, stderr=subprocess.STDOUT)
        try:
            expires = time.monotonic() + 900
            next_menu_key = time.monotonic() + 8
            while time.monotonic() < expires:
                if vm.poll() is not None:
                    raise RuntimeError(f"VM exited early; see {out / 'qemu.log'}")
                console = serial.read_bytes() if serial.exists() else b""
                if all(marker in console for marker in markers):
                    break
                # Older images wait for Enter. OVMF logs its handoff to the
                # bootloader; the BIOS stays silent until Linux starts.
                in_menu = (b"BdsDxe: starting" in console and b"Linux version " not in console
                           if args.uefi else not console)
                if not args.wait_for_menu_default and in_menu and qmp.exists() and time.monotonic() >= next_menu_key:
                    qmp_command(qmp, {"execute": "send-key", "arguments": {
                        "keys": [{"type": "qcode", "data": "ret"}]}})
                    next_menu_key = time.monotonic() + 8
                time.sleep(2)
            else:
                raise TimeoutError(f"Guest did not report both the quote and Mission Control readiness; see {serial}")
            time.sleep(25)
            qmp_command(qmp, {"execute": "screendump", "arguments": {"filename": str(out / "display.ppm")}})
            if args.launch:
                open_mission_control(qmp, serial, out)
            boot = "The menu booted without an injected key. " if args.wait_for_menu_default else ""
            print(f"{boot}Guest ran the sample order and served its snapshot. Inspect {serial} and {out / 'display.ppm'}.")
        finally:
            vm.terminate()
            try:
                vm.wait(timeout=10)
            except subprocess.TimeoutExpired:
                vm.kill()
                vm.wait()


if __name__ == "__main__":
    main()
