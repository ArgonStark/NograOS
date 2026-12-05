#!/usr/bin/env python3
"""Run test_project.py from an operator-owned temporary Python project on Debian x86-64."""
import argparse
import json
import os
from pathlib import Path
import platform
import selectors
import signal
import stat
import subprocess
import sys
import tempfile
import time

BWRAP = Path('/usr/bin/bwrap')
PYTHON = Path('/usr/bin/python3')
LIB = Path('/usr/lib/x86_64-linux-gnu')
OUTPUT_BYTES = 16 * 1024
PROJECT_BYTES = 1024 * 1024
TIMEOUT = 5
EXIT = {'passed': 0, 'failed': 1, 'unavailable': 2, 'timeout': 3, 'output_limit': 4,
        'invalid_project': 5, 'execution_error': 6}


def snapshot(project, dest):
    """Copy top-level Python sources through directory-relative non-following descriptors."""
    if project.parent != Path('/tmp') or project.name in ('', '.', '..'):
        raise ValueError('expected a direct child of /tmp')
    directory = os.open(project, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError('expected an operator-owned project')
        remaining = PROJECT_BYTES
        with os.scandir(directory) as entries:
            for index, entry in enumerate(entries):
                if index >= 128:
                    raise ValueError('too many project entries')
                if entry.name.startswith('.') or not entry.name.endswith('.py'):
                    continue
                fd = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                try:
                    info = os.fstat(fd)
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > remaining:
                        raise ValueError('expected bounded regular Python sources')
                    with os.fdopen(fd, 'rb', closefd=False) as source:
                        data = source.read(remaining + 1)
                    if len(data) > remaining:
                        raise ValueError('source exceeds limit')
                    remaining -= len(data)
                    (dest / entry.name).write_bytes(data)
                finally:
                    os.close(fd)
    finally:
        os.close(directory)
    if not (dest / 'test_project.py').is_file():
        raise ValueError('missing test_project.py')


def command(project):
    if (platform.system() != 'Linux' or platform.machine() != 'x86_64' or not BWRAP.is_file()
            or not os.access(BWRAP, os.X_OK)):
        raise OSError('sandbox unavailable')
    interpreter = PYTHON.resolve(strict=True)
    stdlib = Path('/usr/lib') / interpreter.name
    if not interpreter.name.startswith('python3.') or not (stdlib / 'unittest').is_dir():
        raise OSError('unsupported system interpreter')
    args = [str(BWRAP), '--unshare-user', '--unshare-all', '--disable-userns', '--die-with-parent',
            '--new-session', '--cap-drop', 'ALL', '--clearenv', '--setenv', 'HOME', '/nonexistent',
            '--ro-bind', str(interpreter), str(interpreter), '--ro-bind', str(stdlib), str(stdlib),
            '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64']
    # Mount only loader/runtime libraries for this standard-library unittest profile.
    for name in ('ld-linux-x86-64.so.2', 'libc.so.6', 'libm.so.6', 'libz.so.1', 'libexpat.so.1',
                 'libffi.so.8', 'libseccomp.so.2'):
        lib = LIB / name
        args += ['--ro-bind', str(lib.resolve(strict=True)), str(lib)]
    args += ['--symlink', str(LIB / 'ld-linux-x86-64.so.2'), '/usr/lib64/ld-linux-x86-64.so.2',
             '--ro-bind', str(Path(__file__).with_name('workspace_test_driver.py').resolve()), '/runner.py',
             '--ro-bind', str(project), '/project', '--size', str(8 * 1024 * 1024), '--tmpfs', '/tmp',
             '--chdir', '/project', '--remount-ro', '/', '--', str(interpreter), '-I', '-S', '-B', '/runner.py']
    return args


def run_sandbox(args):
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          start_new_session=True, env={}, bufsize=0) as child:
        deadline = time.monotonic() + TIMEOUT
        output = bytearray()
        outcome = None
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                while True:
                    left = deadline - time.monotonic()
                    if left <= 0 or not selector.select(left):
                        outcome = 'timeout'
                        break
                    data = os.read(child.stdout.fileno(), min(4096, OUTPUT_BYTES + 1 - len(output)))
                    if not data:
                        break
                    output.extend(data)
                    if len(output) > OUTPUT_BYTES:
                        outcome = 'output_limit'
                        break
            if outcome is None:
                code = child.wait(timeout=max(0, deadline - time.monotonic()))
                outcome = {20: 'passed', 21: 'failed', 22: 'invalid_project'}.get(code, 'execution_error')
                if not output.startswith(b'NOGRA-UT-READY\n'):
                    outcome = 'unavailable'
        except subprocess.TimeoutExpired:
            outcome = 'timeout'
        finally:
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
    output = output.removeprefix(b'NOGRA-UT-READY\n')
    text = output.decode('utf-8', 'replace').encode('utf-8')[:OUTPUT_BYTES].decode('utf-8', 'ignore')
    return {'outcome': outcome, 'exit': EXIT[outcome], 'output': text}


def run(project):
    try:
        with tempfile.TemporaryDirectory(prefix='nogra-ut-') as scratch:
            args = command(Path(scratch))
            try:
                snapshot(Path(project), Path(scratch))
            except (OSError, TypeError, ValueError):
                return {'outcome': 'invalid_project', 'exit': EXIT['invalid_project'], 'output': ''}
            return run_sandbox(args)
    except OSError:
        return {'outcome': 'unavailable', 'exit': EXIT['unavailable'], 'output': ''}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('project', type=Path)
    report = run(parser.parse_args().project)
    print(json.dumps(report))
    sys.exit(report['exit'])
