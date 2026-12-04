"""Install NograOS branding into a Linux staging tree."""
import argparse
from contextlib import ExitStack
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys

SOURCE = Path(__file__).resolve().parent
ICONS = Path("usr/share/icons/hicolor")
ASSETS = {
    ICONS / path: SOURCE / "icons/hicolor" / path
    for path in ("16x16/apps/nogra-os.png", "32x32/apps/nogra-os.png", "128x128/apps/nogra-os.png",
                 "scalable/apps/nogra-os.svg", "symbolic/apps/nogra-os-symbolic.svg")
}
ASSETS.update({
    Path("usr/share/pixmaps/nogra-os-logo.svg"): SOURCE / "logo/nogra-mark.svg",
    Path("usr/share/backgrounds/nogra/nogra-light.png"): SOURCE / "wallpapers/nogra-light.png",
    Path("usr/share/backgrounds/nogra/nogra-dark.png"): SOURCE / "wallpapers/nogra-dark.png",
    Path("usr/share/gnome-background-properties/nogra-wallpapers.xml"): SOURCE / "gnome/nogra-wallpapers.xml",
})
DEFAULTS = Path("etc/dconf/db/nogra.d/00-nogra-branding")
PROFILE = Path("etc/dconf/profile/user")
MANIFEST = Path("usr/share/nogra-branding/manifest.txt")
PROFILE_LINE = b"system-db:nogra"
PROFILE_OWNED = "# profile-line added"
PROFILE_PRESENT = "# profile-line pre-existing"
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY


class StagingTree:
    """Hold directory descriptors and open each component without following links."""

    def __init__(self, root, stack):
        if not root or ".." in Path(root).parts:
            raise ValueError("Provide a staging directory without parent traversal")
        self.stack = stack
        self.dirs = {}
        fd = self.keep(os.open("/", DIRECTORY))
        absolute = Path(root).absolute()
        if len(absolute.parts) == 1 and root != "/":
            raise ValueError("Use --root / explicitly for a live system")
        for part in absolute.parts[1:]:
            fd = self.keep(os.open(part, DIRECTORY, dir_fd=fd))
        self.dirs[Path(".")] = fd

    def keep(self, fd):
        self.stack.callback(os.close, fd)
        return fd

    def directory(self, path, create=False):
        if path not in self.dirs:
            parent = self.directory(path.parent, create)
            try:
                fd = os.open(path.name, DIRECTORY, dir_fd=parent)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(path.name, 0o755, dir_fd=parent)
                fd = os.open(path.name, DIRECTORY, dir_fd=parent)
                os.fchmod(fd, 0o755)
            self.dirs[path] = self.keep(fd)
        return self.dirs[path]

    def exists(self, path):
        try:
            info = os.stat(path.name, dir_fd=self.directory(path.parent), follow_symlinks=False)
        except FileNotFoundError:
            return False
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError(f"Expected a single regular file at {path}")
        return True

    def read(self, path):
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self.directory(path.parent))
        with os.fdopen(fd, "rb") as stream:
            return stream.read()

    def write(self, path, data):
        directory = self.directory(path.parent, create=True)
        flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            fd = os.open(path.name, flags | os.O_CREAT | os.O_EXCL, 0o644, dir_fd=directory)
            created = True
        except FileExistsError:
            fd = os.open(path.name, flags, dir_fd=directory)
            created = False
        with os.fdopen(fd, "wb") as stream:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError(f"Expected a single regular file at {path}")
            stream.truncate(0)
            stream.write(data)
            if created or path != PROFILE:
                os.fchmod(fd, 0o644)

    def remove(self, path):
        os.unlink(path.name, dir_fd=self.directory(path.parent))


def apply(args, tree):
    # Preflight the entire destination list before writing any file.
    present = {path for path in (*ASSETS, DEFAULTS, PROFILE, MANIFEST) if tree.exists(path)}
    profile = tree.read(PROFILE) if PROFILE in present else b"user-db:user\n"
    owned = {"/" + str(path): path for path in ASSETS}
    if args.uninstall:
        if MANIFEST not in present:
            return
        entries = tree.read(MANIFEST).decode().splitlines()
        targets = {owned[name] for name in entries if name in owned}
        # Older manifests list assets and the manifest, omitting defaults/profile.
        targets.update((DEFAULTS, MANIFEST))
        profile_lines = profile.splitlines(keepends=True)
        updated = b"".join(line for line in profile_lines if line.rstrip(b"\r\n") != PROFILE_LINE)
        for path in sorted(targets & present):
            print(f"remove {path}")
            if not args.dry_run:
                tree.remove(path)
        if PROFILE in present and PROFILE_PRESENT not in entries and updated != profile and not args.dry_run:
            tree.write(PROFILE, updated)
        if not args.dry_run:
            for path in (MANIFEST.parent, DEFAULTS.parent, Path("usr/share/backgrounds/nogra")):
                try:
                    os.rmdir(path.name, dir_fd=tree.directory(path.parent))
                except OSError:
                    pass  # Keep shared or non-empty directories.
        return

    data = {path: source.read_bytes() for path, source in ASSETS.items()}
    data[DEFAULTS] = (SOURCE / "dconf/00-nogra-branding").read_bytes()
    if args.dark_default:
        data[DEFAULTS] += b"color-scheme='prefer-dark'\n"
    if PROFILE_LINE not in profile.splitlines():
        data[PROFILE] = profile + (b"\n" if profile and not profile.endswith(b"\n") else b"") + PROFILE_LINE + b"\n"
    existing = tree.read(MANIFEST).decode().splitlines() if MANIFEST in present else []
    # Historical manifests predate this marker and always removed the profile line.
    added = PROFILE in data or (MANIFEST in present and PROFILE_PRESENT not in existing)
    marker = PROFILE_OWNED if added else PROFILE_PRESENT
    data[MANIFEST] = ("\n".join([*owned, "/" + str(MANIFEST), marker]) + "\n").encode()
    for path, contents in data.items():
        print(f"install {path}")
        if not args.dry_run:
            tree.write(path, contents)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, help="Staging directory, or / for a live system")
    for flag in ("dark-default", "no-update", "uninstall", "dry-run"):
        parser.add_argument("--" + flag, action="store_true")
    args = parser.parse_args()
    with ExitStack() as stack:
        apply(args, StagingTree(args.root, stack))
    if args.no_update or args.dry_run or args.uninstall:
        return
    if args.root == "/":
        for cmd in (["gtk-update-icon-cache", "-q", "-f", "-t", "/usr/share/icons/hicolor"], ["dconf", "update"]):
            if shutil.which(cmd[0]):
                subprocess.run(cmd, check=False)
    else:
        print("Inside the image, run gtk-update-icon-cache -q -f -t /usr/share/icons/hicolor && dconf update")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
