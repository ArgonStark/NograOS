#!/usr/bin/env python3
"""Capture two verified native mission checkpoints from a disposable QEMU guest."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import socket
import struct
import time

SCENES = ("running", "completed")
IDENTIFIER = re.compile(r"[0-9a-f]{24}")
SOURCE = re.compile(r"[0-9a-f]{40}")
SHA256 = re.compile(r"[0-9a-f]{64}")
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._ -]{0,31}")


def marker(line, nonce):
    if len(line) > 160:
        return None
    try:
        value = json.loads(line)
    except (ValueError, UnicodeError):
        return None
    if not isinstance(value, dict) or set(value) != {"nonce", "scene", "mission"} or value["nonce"] != nonce:
        return None
    scene, mission = value["scene"], value["mission"]
    if type(mission) is not int or mission >= 2**53:
        return None
    if (scene in SCENES and mission > 0) or (scene == "accepted" and mission == 0):
        return scene, mission
    return None


def screenshot(monitor, path):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(4)
        connection.connect(str(monitor))
        with connection.makefile("rwb") as stream:
            if "QMP" not in json.loads(stream.readline()):
                raise RuntimeError("Missing QEMU monitor greeting")
            commands = [{"execute": "qmp_capabilities"},
                        {"execute": "screendump", "arguments": {"filename": str(path), "format": "png"}}]
            for command in commands:
                stream.write(json.dumps(command).encode() + b"\n")
                stream.flush()
                while True:
                    reply = json.loads(stream.readline())
                    if "error" in reply:
                        raise RuntimeError("The QEMU monitor rejected the screenshot request")
                    if "return" in reply:
                        break


def image_dimensions(path):
    with path.open("rb") as frame:
        header = frame.read(24)
    if len(header) != 24 or header[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR":
        raise ValueError("The VM monitor did not produce a PNG frame")
    width, height = struct.unpack(">II", header[16:24])
    if not 640 <= width <= 4096 or not 480 <= height <= 2160:
        raise ValueError("Use a guest resolution between 640×480 and 4096×2160")
    return width, height


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def record(args):
    if file_sha256(args.iso) != args.sha256:
        raise ValueError("ISO SHA-256 differs from the accepted artifact")
    args.output.mkdir(mode=0o700)
    previous_mission = None
    frames = []
    wait_until = time.monotonic() + args.timeout
    with args.witness.open("rb") as witness:
        witness.seek(0, 2)
        print("Waiting for a fresh native mission on the guest capture port.", flush=True)
        while time.monotonic() < wait_until:
            position = witness.tell()
            line = witness.readline(161)
            if not line.endswith(b"\n"):
                if len(line) < 161:
                    witness.seek(position)
                    time.sleep(0.1)
                continue
            step = marker(line, args.nonce)
            if step is None:
                continue
            scene, mission = step
            if len(frames) < len(SCENES):
                if scene != SCENES[len(frames)] or (previous_mission is not None and mission != previous_mission):
                    raise ValueError("Unexpected guest proof order or mission ID")
                name = f"gnome-{args.source[:7]}-{scene}.png"
                image = args.output.resolve() / name
                screenshot(args.qmp, image)
                width, height = image_dimensions(image)
                frames.append({"scene": scene, "file": name, "width": width, "height": height,
                               "sha256": file_sha256(image)})
                previous_mission = mission
                continue
            if scene != "accepted":
                raise ValueError("Expected the full native QA acceptance marker")
            manifest = {"version": args.version, "source": args.source, "isoSha256": args.sha256,
                        "mission": previous_mission, "frames": frames}
            (args.output / "nativeDemoCapture.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
            return
    raise TimeoutError("No complete native mission capture arrived before the deadline")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("iso", type=Path, help="exact ISO previously used in offline VM install acceptance")
    parser.add_argument("output", type=Path, help="new private evidence directory")
    parser.add_argument("--qmp", type=Path, required=True, help="QMP socket of the disposable installed guest")
    parser.add_argument("--witness", type=Path, required=True, help="host file for org.nograos.qa.capture guest serial output")
    parser.add_argument("--nonce", required=True, help="fresh 24-digit lowercase hex nonce for this QA run")
    parser.add_argument("--source", required=True, help="full source commit from the build provenance")
    parser.add_argument("--version", required=True, help="candidate name from the build provenance")
    parser.add_argument("--sha256", required=True, help="accepted SHA-256 from the ISO verification")
    parser.add_argument("--timeout", type=int, default=120, help="seconds to wait for the guest proof")
    args = parser.parse_args()
    checks = ((IDENTIFIER, args.nonce), (SOURCE, args.source), (SHA256, args.sha256), (VERSION, args.version))
    if any(not pattern.fullmatch(value) for pattern, value in checks) or not 1 <= args.timeout <= 600:
        parser.error("Check the nonce, commit, version, SHA-256 and timeout formats")
    if not args.iso.is_file() or not args.witness.is_file() or not args.qmp.is_socket():
        parser.error("Pass a local regular ISO and witness file and a local QEMU monitor socket")
    try:
        record(args)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"Capture failed: {error}\n")


if __name__ == "__main__":
    main()
