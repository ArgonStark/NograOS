#!/usr/bin/env python3
"""Check the Mission Control release input before copying it into the live filesystem."""
import filecmp
import json
from pathlib import Path
import re
import shutil
import sys


def stage(src, dist, target):
    contracts = json.loads((src / "runtime/public-contract-files.json").read_text())
    public = {Path("contracts") / name: src / "contracts" / name for name in contracts}
    fonts = src / "apps/mission-control/public/fonts"
    for font in [fonts / "OFL.txt", *fonts.glob("*.woff2")]:
        public[Path("fonts") / font.name] = font
    # Brand files: the page logo and the favicon. They ship from the app's public/ folder.
    app_public = src / "apps/mission-control/public"
    for name in ("favicon.svg", "favicon-32.png"):
        public[Path(name)] = app_public / name
    for logo in (app_public / "brand").glob("*.svg"):
        public[Path("brand") / logo.name] = logo
    directories = {Path("assets"), *(parent for path in public for parent in path.parents)}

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
            elif name in public and path.is_file() and filecmp.cmp(path, public[name], shallow=False):
                files.append(name)
            else:
                raise ValueError(f"Unexpected file or directory in Mission Control dist: {name}")

    visit(dist)
    (target / "assets").mkdir(parents=True, exist_ok=True)
    for name in files:
        destination = target / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(dist / name, destination)


if __name__ == "__main__":
    try:
        stage(*(Path(arg) for arg in sys.argv[1:]))
    except (OSError, ValueError) as error:
        sys.exit(str(error))
