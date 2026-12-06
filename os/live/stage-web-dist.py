#!/usr/bin/env python3
"""Check the Mission Control release input before copying it into the live filesystem."""
import filecmp
import hashlib
import json
from pathlib import Path
import re
import shutil
import sys


def recording_frames(src):
    base = src / "apps/mission-control/src"
    manifest_path = base / "nativeDemoCapture.json"
    if not manifest_path.is_file():
        return {}
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest is None:
        return {}
    if not isinstance(manifest, dict) or not re.fullmatch(r"[a-f0-9]{40}", str(manifest.get("source"))):
        raise ValueError("Invalid native GNOME recording source")
    frames = manifest.get("frames")
    if not isinstance(frames, list) or len(frames) != 2:
        raise ValueError("Invalid native GNOME recording frames")
    allowed = {}
    for frame, scene in zip(frames, ("running", "completed")):
        stem = f"gnome-{manifest['source'][:7]}-{scene}"
        if not isinstance(frame, dict) or frame.get("file") != f"{stem}.png" or frame.get("scene") != scene:
            raise ValueError("Invalid native GNOME recording filename")
        image = base / "media/native-demo" / frame["file"]
        if image.is_symlink() or not image.is_file() or hashlib.sha256(image.read_bytes()).hexdigest() != frame.get("sha256"):
            raise ValueError("Native GNOME recording checksum mismatch")
        allowed[stem] = image
    return allowed


def ens_outputs(src):
    source = src / "apps/mission-control/ens"
    if not source.exists():
        return {}
    pins = json.loads((source / "dist-sha256.json").read_text(encoding="utf-8"))
    if not isinstance(pins, dict) or set(pins) != {"index.html", "authority.js", "licenses.txt"}:
        raise ValueError("Invalid ENS checker file list")
    if any(not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value) for value in pins.values()):
        raise ValueError("Invalid ENS checker checksum")
    return {Path("ens") / name: value for name, value in pins.items()}


def stage(src, dist, target):
    contracts = json.loads((src / "runtime/public-contract-files.json").read_text())
    public = {Path("contracts") / name: src / "contracts" / name for name in contracts}
    fonts = src / "apps/mission-control/public/fonts"
    for font in [fonts / "OFL.txt", fonts / "Inter-OFL.txt", *fonts.glob("*.woff2")]:
        public[Path("fonts") / font.name] = font
    app_public = src / "apps/mission-control/public"
    for name in ("brand/nogra-mark.svg", "favicon.svg", "favicon-32.png",
                 "market/hosted-models.json", "market/inference-openapi.json", "market/inference-api.md",
                 "releases/rc9-01085d2.md"):
        public[Path(name)] = app_public / name
    directories = {Path("assets"), *(parent for path in public for parent in path.parents)}

    ens = ens_outputs(src)
    if ens:
        directories.add(Path("ens"))

    recorded = recording_frames(src)
    files = []

    def visit(directory):
        for path in directory.iterdir():
            name = path.relative_to(dist)
            if path.is_symlink():
                raise ValueError(f"Unexpected link in Mission Control dist: {name}")
            if path.is_dir() and name in directories:
                visit(path)
            elif path.is_file() and (name == Path("index.html") or
                    re.fullmatch(r"assets/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.(?:js|css)", name.as_posix())):
                files.append(name)
            elif (frame := re.fullmatch(r"assets/(gnome-[a-f0-9]{7}-(?:running|completed))-[A-Za-z0-9_-]{8}\.png", name.as_posix())) \
                    and frame.group(1) in recorded and path.is_file() and filecmp.cmp(path, recorded[frame.group(1)], shallow=False):
                files.append(name)
            elif name in ens and path.is_file():
                if hashlib.sha256(path.read_bytes()).hexdigest() != ens[name]:
                    raise ValueError(f"ENS checker checksum mismatch: {name}")
                files.append(name)
            elif name in public and path.is_file() and filecmp.cmp(path, public[name], shallow=False):
                files.append(name)
            else:
                raise ValueError(f"Unexpected file or directory in Mission Control dist: {name}")

    visit(dist)
    missing = ens.keys() - set(files)
    if missing:
        raise ValueError(f"Missing ENS checker file: {min(missing)}")
    staged_ens = target / "ens"
    if staged_ens.is_symlink() or (staged_ens.exists() and not staged_ens.is_dir()):
        raise ValueError("Unexpected staged ENS checker directory")
    if staged_ens.is_dir():
        for path in staged_ens.iterdir():
            if path.relative_to(target) not in ens or path.is_symlink() or not path.is_file():
                raise ValueError(f"Unexpected staged ENS checker entry: {path.name}")
    # The GNOME user and the rootless Mission Control service both read this tree.
    staged_directories = {Path("assets"), *(parent for name in files for parent in name.parents)}
    for name in sorted(staged_directories, key=lambda path: len(path.parts)):
        destination = target / name
        if destination.is_symlink():
            raise ValueError(f"Unexpected link in staged Mission Control directory: {name}")
        destination.mkdir(parents=True, exist_ok=True)
        destination.chmod(0o755)
    for name in files:
        destination = target / name
        if destination.is_symlink():
            raise ValueError(f"Unexpected link in staged Mission Control file: {name}")
        shutil.copyfile(dist / name, destination)
        destination.chmod(0o644)


if __name__ == "__main__":
    try:
        stage(*(Path(arg) for arg in sys.argv[1:]))
    except (OSError, ValueError) as error:
        sys.exit(str(error))
