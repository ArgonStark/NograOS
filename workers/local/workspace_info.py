"""Read project markers in an operator-selected workspace."""
import os
from pathlib import Path
import stat


PROJECT_MARKERS = {
    "Cargo.toml": "rust",
    "package.json": "node",
    "pyproject.toml": "python",
    "go.mod": "go",
    "Makefile": "make",
    "compose.yaml": "compose",
    "Dockerfile": "docker",
    "README.md": None,
    "AGENTS.md": None,
}


def marker_type(directory, name):
    try:
        return os.stat(name, dir_fd=directory, follow_symlinks=False).st_mode
    except FileNotFoundError:
        return 0


def inspect_workspace(path):
    if not isinstance(path, str) or not path.startswith("/") or "\x00" in path:
        raise ValueError("Choose an absolute workspace directory.")
    root = Path(path)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        markers = [name for name in PROJECT_MARKERS if stat.S_ISREG(marker_type(fd, name))]
        git = marker_type(fd, ".git")
    finally:
        os.close(fd)
    return {
        "workspace": root.name,
        "markers": markers,
        "ecosystems": [PROJECT_MARKERS[name] for name in markers if PROJECT_MARKERS[name]],
        "git_metadata_present": bool(stat.S_ISDIR(git) or stat.S_ISREG(git)),
    }
