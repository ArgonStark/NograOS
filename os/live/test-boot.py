#!/usr/bin/env python3
"""Boot a live ISO in a diskless VM and save serial and graphical evidence."""
import argparse
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time


def capture_display(qmp_path, output):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(10)
        connection.connect(str(qmp_path))
        with connection.makefile("rwb") as stream:
            greeting = json.loads(stream.readline())
            if "QMP" not in greeting:
                raise RuntimeError("Missing QEMU monitor greeting")
            for command in [
                {"execute": "qmp_capabilities"},
                {"execute": "screendump", "arguments": {"filename": str(output)}},
            ]:
                stream.write(json.dumps(command).encode() + b"\n")
                stream.flush()
                while True:
                    message = json.loads(stream.readline())
                    if "error" in message:
                        raise RuntimeError(message["error"])
                    if "return" in message:
                        break


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("iso", type=Path)
    parser.add_argument("output", type=Path, help="new directory for boot evidence")
    args = parser.parse_args()
    iso = args.iso.resolve(strict=True)
    out = args.output.resolve()
    out.mkdir()
    serial = out / "serial.log"
    marker = b"NOGRA_DEMO_QUOTE_READY"
    with tempfile.TemporaryDirectory() as tmp, (out / "qemu.log").open("wb") as log:
        qmp = Path(tmp) / "monitor.sock"
        vm = subprocess.Popen([
            "qemu-system-x86_64", "-machine", "accel=kvm:tcg", "-m", "3072",
            "-smp", "2", "-boot", "order=d", "-cdrom", str(iso), "-nic", "none",
            "-no-reboot", "-display", "none", "-serial", f"file:{serial}",
            "-qmp", f"unix:{qmp},server=on,wait=off",
        ], stdout=log, stderr=subprocess.STDOUT)
        try:
            expires = time.monotonic() + 900
            while time.monotonic() < expires:
                if vm.poll() is not None:
                    raise RuntimeError(f"VM exited early; see {out / 'qemu.log'}")
                if serial.exists() and marker in serial.read_bytes():
                    break
                time.sleep(2)
            else:
                raise TimeoutError(f"Guest did not report the sample quote; see {serial}")
            time.sleep(25)
            capture_display(qmp, out / "display.ppm")
            print(f"Guest ran the sample order. Inspect {serial} and {out / 'display.ppm'}.")
        finally:
            vm.terminate()
            try:
                vm.wait(timeout=10)
            except subprocess.TimeoutExpired:
                vm.kill()
                vm.wait()


if __name__ == "__main__":
    main()
