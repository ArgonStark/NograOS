#!/usr/bin/env python3
"""Build a transport-only bundle with a public worker verification key."""
import argparse
import hashlib
from pathlib import Path
import subprocess
import tarfile

parser=argparse.ArgumentParser()
parser.add_argument("public_key",type=Path);parser.add_argument("output",type=Path)
args=parser.parse_args()
pub=args.public_key.read_bytes()
if not pub.startswith(b"-----BEGIN PUBLIC KEY-----") or pub.count(b"-----BEGIN")!=1:
    parser.error("Provide only the PEM public key")
der=subprocess.check_output(["openssl","pkey","-pubin","-in",args.public_key,"-outform","DER"])
if not der.startswith(bytes.fromhex("302a300506032b6570032100")) or len(der)!=44:
    parser.error("Expected an Ed25519 public key")
args.output.mkdir(mode=0o700,parents=True,exist_ok=False)
source=Path(__file__).resolve().parent
archive=args.output/"relay.tgz"
with tarfile.open(archive,"w:gz") as tar:
    for name in ("gateway.py","relay.py","vm.py"):
        tar.add(source/name,arcname=name)
    tar.add(args.public_key,arcname="worker.pub")
sha=hashlib.sha256(archive.read_bytes()).hexdigest()
installer=(source/"install-relay.sh.in").read_text().replace("@ARCHIVE_SHA@",sha).replace("@RELEASE@",sha[:12]).replace("@KEY_SHA@",hashlib.sha256(der).hexdigest())
(args.output/"install.sh").write_text(installer)
print(sha,archive)
