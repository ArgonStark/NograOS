"""Verify and invoke the reviewed Linux host for the fixed compute probe."""

from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import platform
import select
import signal
import stat
import struct
import subprocess
import tempfile
import time

from compute_lease import MANIFEST_SHA256, MAX_SEED, SERVICE, Rejected, integer, probe_report


WIRE_RESULT = struct.Struct("<IQ")
MAX_BINARY_BYTES = 4 * 1024 * 1024


def read_artifact(path, limit, *, executable=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        mode = os.fstat(file.fileno()).st_mode
        if not stat.S_ISREG(mode) or (executable and (
                not mode & stat.S_IXUSR or mode & (stat.S_ISUID | stat.S_ISGID))):
            raise Rejected("invalid_probe_artifact")
        raw = file.read(limit + 1)
    if len(raw) > limit:
        raise Rejected("invalid_probe_artifact")
    return raw


@contextmanager
def verified_probe(directory, expected_sha256):
    if (platform.system(), platform.machine()) != ("Linux", "x86_64"):
        raise Rejected("backend_unavailable")
    directory = Path(directory)
    try:
        manifest = read_artifact(directory / "manifest.json", 16 * 1024)
        if hashlib.sha256(manifest).hexdigest() != MANIFEST_SHA256:
            raise Rejected("probe_manifest_mismatch")
        binary = read_artifact(directory / "compute-vm", MAX_BINARY_BYTES, executable=True)
        if hashlib.sha256(binary).hexdigest() != expected_sha256:
            raise Rejected("probe_binary_mismatch")
        # ELF64 little-endian x86-64 executable or position-independent image.
        if (len(binary) < 64 or binary[:7] != b"\x7fELF\x02\x01\x01"
                or struct.unpack_from("<HH", binary, 16) not in ((2, 62), (3, 62))):
            raise Rejected("invalid_probe_artifact")
        # Copy reviewed bytes to an unnamed inode on the same filesystem. Drop
        # the writable handle before exec. Replacing the source path cannot swap
        # the image, and its filesystem still governs whether exec is permitted.
        with tempfile.TemporaryFile(dir=directory) as image:
            image.write(binary)
            image.flush()
            os.fchmod(image.fileno(), 0o500)
            fd = os.open(f"/proc/self/fd/{image.fileno()}", os.O_RDONLY | os.O_CLOEXEC)
    except OSError as error:
        raise Rejected("backend_unavailable") from error
    try:
        yield fd
    finally:
        os.close(fd)


def run_probe(fd, seed, deadline):
    if not integer(seed, 0, MAX_SEED):
        raise Rejected("invalid_probe_seed")
    started = time.monotonic()
    if started >= deadline:
        raise Rejected("probe_timeout")
    request = MANIFEST_SHA256.encode("ascii") + struct.pack("<I", seed)
    try:
        with subprocess.Popen([f"/proc/self/fd/{fd}"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env={}, cwd="/", pass_fds=(fd,), bufsize=0) as probe:
            try:
                # The native host treats EOF on this pipe as loss of its owner.
                if os.write(probe.stdin.fileno(), request) != len(request):
                    raise Rejected("probe_request_unavailable")
                output = bytearray()
                while len(output) <= WIRE_RESULT.size:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not select.select([probe.stdout], [], [], remaining)[0]:
                        raise Rejected("probe_timeout")
                    chunk = os.read(probe.stdout.fileno(), WIRE_RESULT.size + 1 - len(output))
                    if not chunk:
                        break
                    output.extend(chunk)
                if len(output) > WIRE_RESULT.size:
                    raise Rejected("invalid_probe_report")
                code = probe.wait(timeout=max(0, deadline - time.monotonic()))
            finally:
                if probe.poll() is None:
                    probe.kill()
    except subprocess.TimeoutExpired as error:
        raise Rejected("probe_timeout") from error
    except (BrokenPipeError, OSError) as error:
        raise Rejected("backend_unavailable") from error
    if time.monotonic() >= deadline or code == -signal.SIGALRM:
        raise Rejected("probe_timeout")
    if code == -signal.SIGXCPU:
        raise Rejected("probe_cpu_limit")
    if code:
        raise Rejected("backend_unavailable" if code == 69 else "probe_failed")
    if len(output) != WIRE_RESULT.size:
        raise Rejected("invalid_probe_report")
    value, cpu_ns = WIRE_RESULT.unpack(output)
    report = {"scope": "local_vm_probe", "status": "completed", "service": SERVICE,
              "manifest_sha256": MANIFEST_SHA256, "result_u32": value, "worker_cpu_ns": cpu_ns,
              "wall_ns": round((time.monotonic() - started) * 1_000_000_000)}
    probe_report(report, seed)
    return report
