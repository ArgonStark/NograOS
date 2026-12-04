#!/usr/bin/env python3
"""Preview one Python source change and apply the approved bytes to a new disposable project."""
import argparse
import difflib
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

import workspace_unittest as runner


MAX_SOURCE = 64 * 1024
MAX_LINES = 2048
NAME = re.compile(r'[A-Za-z_][A-Za-z_0-9]*\.py')
SHA = re.compile(r'[0-9a-f]{64}')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def lines(data):
    if not isinstance(data, bytes) or len(data) > MAX_SOURCE or b'\0' in data:
        raise ValueError('Expected at most 64 KiB of UTF-8 Python source.')
    result = io.StringIO(data.decode('utf-8'), newline='\n').readlines()
    if len(result) > MAX_LINES:
        raise ValueError('Change exceeds the reviewable line limit.')
    return result


def source_manifest(copy):
    return [(path.name, digest(path.read_bytes())) for path in sorted(copy.iterdir())]


def change(project, filename, base_sha256, replacement, *, approval=None, expected_sources=None):
    """Omit approval to preview. Supply that preview's proposal_sha256 to create a runnable copy."""
    if not isinstance(filename, str) or not NAME.fullmatch(filename):
        raise ValueError('Select one top-level Python basename.')
    if not isinstance(base_sha256, str) or not SHA.fullmatch(base_sha256):
        raise ValueError('Expected a lowercase SHA-256 for the original file.')
    if approval is not None and (not isinstance(approval, str) or not SHA.fullmatch(approval)):
        raise ValueError('Expected the SHA-256 of the approved proposal.')
    after = lines(replacement)
    project = Path(project)
    copy = Path(tempfile.mkdtemp(dir='/tmp', prefix='nogra-change-'))
    keep = False
    try:
        # The runner copies eligible sources by directory descriptor; hidden and non-Python inputs stay out.
        runner.snapshot(project, copy)
        target = copy / filename
        if not target.is_file():
            raise ValueError('The selected source file is missing.')
        original = target.read_bytes()
        if digest(original) != base_sha256:
            raise ValueError('The selected file differs from its base SHA-256.')
        if replacement == original:
            raise ValueError('The proposed change is empty.')
        before = lines(original)

        if sum(path.stat().st_size for path in copy.iterdir()) - len(original) + len(replacement) > runner.PROJECT_BYTES:
            raise ValueError('Changed project exceeds the runner source limit.')
        # Bind approval to the selected directory, every runnable source and the exact replacement bytes.
        replacement_sha = digest(replacement)
        manifest = source_manifest(copy)
        if expected_sources is not None and manifest != expected_sources:
            raise ValueError('The workspace changed during proposal generation.')
        identity = ['nogra-workspace-change-v1', str(project), filename, manifest, replacement_sha]
        proposal = digest(json.dumps(identity, separators=(',', ':')).encode('ascii'))
        if approval is None:
            diff = []
            for line in difflib.unified_diff(before, after, fromfile='a/' + filename, tofile='b/' + filename):
                diff.append(line)
                if not line.endswith('\n'):
                    diff.append('\n\\ No newline at end of file\n')
            return {'outcome': 'proposed', 'file': filename, 'base_sha256': base_sha256,
                    'replacement_sha256': replacement_sha, 'proposal_sha256': proposal, 'diff': ''.join(diff)}
        if approval != proposal:
            raise ValueError('The selected project or replacement differs from the approved proposal.')

        with tempfile.NamedTemporaryFile(dir=copy, delete=False) as pending:
            pending.write(replacement)
        os.replace(pending.name, target)
        keep = True
        return {'outcome': 'applied', 'file': filename, 'proposal_sha256': proposal, 'workspace': str(copy)}
    finally:
        if not keep:
            shutil.rmtree(copy)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='operation', required=True)
    for action in ('preview', 'apply'):
        cmd = actions.add_parser(action)
        cmd.add_argument('project', type=Path)
        cmd.add_argument('filename')
        cmd.add_argument('--base-sha256', required=True)
        if action == 'apply':
            cmd.add_argument('--approve', required=True, help='proposal_sha256 from your reviewed preview')
    args = parser.parse_args()
    try:
        result = change(args.project, args.filename, args.base_sha256, sys.stdin.buffer.read(MAX_SOURCE + 1),
                        approval=getattr(args, 'approve', None))
    except (OSError, ValueError) as exc:
        print(json.dumps({'outcome': 'rejected', 'reason': str(exc)}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    sys.exit(main())
