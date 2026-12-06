#!/usr/bin/env python3
"""Stage a small Mission Control dist and check that the brand files travel and strangers do not."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile

spec = importlib.util.spec_from_file_location("stage_web_dist", Path(__file__).with_name("stage-web-dist.py"))
stage_web_dist = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage_web_dist)


def write(path, text="x"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def build(work, extra=None):
    src, dist, target = work / "src", work / "dist", work / "target"
    write(src / "runtime/public-contract-files.json", '["order-v1.md"]')
    write(src / "contracts/order-v1.md", "contract")
    public = src / "apps/mission-control/public"
    write(public / "fonts/OFL.txt", "ofl")
    write(public / "fonts/Inter-OFL.txt", "Inter OFL")
    write(public / "fonts/Vazirmatn-VF.woff2", "font")
    write(public / "fonts/InterVariable.woff2", "Inter")
    write(public / "favicon.svg", "<svg/>")
    write(public / "favicon-32.png", "png")
    write(public / "brand/nogra-mark.svg", "<svg>mark</svg>")
    write(public / "market/hosted-models.json", '{"models":[]}')
    write(public / "market/inference-openapi.json", '{"openapi":"3.1.0"}')
    write(public / "market/inference-api.md", "# Buyer API")
    write(public / "releases/rc9-01085d2.md", "RC9")
    for rel in ("fonts/OFL.txt", "fonts/Inter-OFL.txt", "fonts/Vazirmatn-VF.woff2", "fonts/InterVariable.woff2",
                "favicon.svg", "favicon-32.png", "brand/nogra-mark.svg", "market/hosted-models.json",
                "market/inference-openapi.json", "market/inference-api.md", "releases/rc9-01085d2.md"):
        write(dist / rel, (public / rel).read_text())
    write(dist / "contracts/order-v1.md", "contract")
    write(dist / "index.html", "<html/>")
    write(dist / "assets/index-abcd1234.js", "js")
    if extra:
        write(dist / extra, "stray")
    return src, dist, target


with tempfile.TemporaryDirectory() as tmp:
    src, dist, target = build(Path(tmp) / "ok")
    previous_mask = os.umask(0o077)
    try:
        write(target / "index.html", "previously staged")
        stage_web_dist.stage(src, dist, target)
    finally:
        os.umask(previous_mask)
    staged = {p.relative_to(target).as_posix() for p in target.rglob("*") if p.is_file()}
    built = {p.relative_to(dist).as_posix() for p in dist.rglob("*") if p.is_file()}
    assert staged == built, (staged ^ built)
    assert "brand/nogra-mark.svg" in staged and "favicon.svg" in staged and "favicon-32.png" in staged
    assert {"fonts/Inter-OFL.txt", "fonts/InterVariable.woff2"} <= staged
    assert stat.S_IMODE(target.stat().st_mode) == 0o755
    for path in target.rglob("*"):
        assert stat.S_IMODE(path.stat().st_mode) == (0o755 if path.is_dir() else 0o644), path

with tempfile.TemporaryDirectory() as tmp:
    src, dist, target = build(Path(tmp) / "stray", extra="brand/other.svg")
    write(src / "apps/mission-control/public/brand/other.svg", "stray")
    try:
        stage_web_dist.stage(src, dist, target)
    except ValueError as error:
        assert "other.svg" in str(error), str(error)
    else:
        raise AssertionError("an unlisted brand file was staged")

with tempfile.TemporaryDirectory() as tmp:
    src, dist, target = build(Path(tmp) / "changed")
    write(dist / "brand/nogra-mark.svg", "<svg>edited after the build</svg>")
    try:
        stage_web_dist.stage(src, dist, target)
    except ValueError:
        pass
    else:
        raise AssertionError("a brand file that differs from the source was staged")

for rel in ("releases/other.md", "market/other.json", "releases/rc9-01085d2.md", "market/hosted-models.json",
            "market/inference-openapi.json", "market/inference-api.md"):
    with tempfile.TemporaryDirectory() as tmp:
        src, dist, target = build(Path(tmp))
        write(dist / rel, "unexpected file or modified release data")
        try:
            stage_web_dist.stage(src, dist, target)
        except ValueError as error:
            assert rel in str(error), str(error)
        else:
            raise AssertionError(f"unverified {rel} was staged")

with tempfile.TemporaryDirectory() as tmp:
    src, dist, target = build(Path(tmp))
    pins = {}
    for name in ("index.html", "authority.js", "licenses.txt"):
        write(dist / "ens" / name, name)
        pins[name] = hashlib.sha256(name.encode()).hexdigest()
    write(src / "apps/mission-control/ens/dist-sha256.json", json.dumps(pins))
    stage_web_dist.stage(src, dist, target)
    for name in pins:
        assert (target / "ens" / name).read_bytes() == (dist / "ens" / name).read_bytes()

    def rejected(name):
        try:
            stage_web_dist.stage(src, dist, target)
        except ValueError as error:
            assert name in str(error), error
        else:
            raise AssertionError(f"unverified {name} was staged")

    for name in ("extra.json", "extra.wasm"):
        write(dist / "ens" / name)
        rejected(name)
        (dist / "ens" / name).unlink()
        write(target / "ens" / name)
        rejected(name)
        (target / "ens" / name).unlink()
    for name in pins:
        asset = dist / "ens" / name
        asset.unlink()
        rejected(name)
        asset.symlink_to(target / "ens" / name)
        rejected(name)
        asset.unlink()
        write(asset, "modified")
        rejected(name)
        write(asset, name)

print("stage-web-dist brand, release and ENS resource tests passed")
