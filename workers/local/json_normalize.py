"""Validate and normalize one bounded UTF-8 JSON document from stdin."""
import ctypes
from decimal import Decimal, InvalidOperation
import errno
import hashlib
import json
import mmap
import os
import resource
import signal
import sys

from .json_input import DuplicateKey, unique_fields


SERVICE = "json-normalize"
LIMITS = {"max_input_bytes": 16_384, "max_canonical_bytes": 16_384, "max_depth": 32, "max_values": 2048,
          "max_number_token_bytes": 96, "max_coefficient_digits": 64, "max_abs_decimal_exponent": 308}
MAX_SECONDS = 1
MAX_MEMORY_BYTES = 128 * 1024**2
MAX_RESULT_BYTES = 2 * LIMITS["max_canonical_bytes"] + 1024
ERRORS = frozenset({"input_too_large", "invalid_utf8", "duplicate_key", "invalid_json", "depth_limit", "value_limit",
                    "invalid_unicode", "number_limit", "canonical_too_large"})


class InvalidDocument(ValueError):
    pass


class Number(str):
    """An exact, normalized JSON number token."""


def number(token):
    if len(token) > LIMITS["max_number_token_bytes"]:
        raise InvalidDocument("number_limit")
    try:
        minus, digits, exponent = Decimal(token).as_tuple()
    except InvalidOperation:
        raise InvalidDocument("number_limit") from None
    if len(digits) > LIMITS["max_coefficient_digits"] or abs(exponent) > LIMITS["max_abs_decimal_exponent"]:
        raise InvalidDocument("number_limit")
    coefficient = "".join(map(str, digits)).rstrip("0")
    if not coefficient:
        return Number("0")
    exponent += len(digits) - len(coefficient)
    if abs(exponent) > LIMITS["max_abs_decimal_exponent"]:
        raise InvalidDocument("number_limit")
    prefix = "-" if minus else ""
    return Number(prefix + coefficient + (f"e{exponent}" if exponent else ""))


def nonfinite(_):
    raise InvalidDocument("invalid_json")


def serialize(value, depth, budget):
    budget[0] -= 1
    if budget[0] < 0:
        raise InvalidDocument("value_limit")
    if isinstance(value, (dict, list)):
        if depth >= LIMITS["max_depth"]:
            raise InvalidDocument("depth_limit")
        if isinstance(value, dict):
            fields = (json.dumps(key, ensure_ascii=False) + ":" + serialize(value[key], depth + 1, budget)
                      for key in sorted(value))
            return "{" + ",".join(fields) + "}"
        return "[" + ",".join(serialize(item, depth + 1, budget) for item in value) + "]"
    if isinstance(value, Number):
        return str(value)
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def normalize(raw):
    if len(raw) > LIMITS["max_input_bytes"]:
        raise InvalidDocument("input_too_large")
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields, parse_int=number,
                           parse_float=number, parse_constant=nonfinite)
        data = serialize(value, 0, [LIMITS["max_values"]]).encode("utf-8")
    except UnicodeDecodeError:
        raise InvalidDocument("invalid_utf8") from None
    except UnicodeEncodeError:
        raise InvalidDocument("invalid_unicode") from None
    except DuplicateKey:
        raise InvalidDocument("duplicate_key") from None
    except RecursionError:
        raise InvalidDocument("depth_limit") from None
    except json.JSONDecodeError:
        raise InvalidDocument("invalid_json") from None
    if len(data) > LIMITS["max_canonical_bytes"]:
        raise InvalidDocument("canonical_too_large")
    return data


def result(raw):
    base = {"version": 1, "service_id": SERVICE}
    try:
        data = normalize(raw)
    except InvalidDocument as error:
        return {**base, "valid": False, "error": str(error)}
    return {**base, "valid": True, "canonical_json": data.decode("utf-8"),
            "canonical_sha256": hashlib.sha256(data).hexdigest()}


def constrain():
    soft, hard = resource.getrlimit(resource.RLIMIT_AS)
    limit = min(value for value in (soft, hard, MAX_MEMORY_BYTES) if value != resource.RLIM_INFINITY)
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # Install after loading the trusted Python modules and before reading input.
    # New files, network sockets and process creation are outside this allowlist.
    seccomp = ctypes.CDLL("libseccomp.so.2")
    ptr = ctypes.c_void_p
    seccomp.seccomp_init.argtypes = [ctypes.c_uint32]
    seccomp.seccomp_init.restype = ptr
    seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    seccomp.seccomp_rule_add.argtypes = [ptr, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    class Argument(ctypes.Structure):
        _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_int),
                    ("first", ctypes.c_uint64), ("second", ctypes.c_uint64)]

    seccomp.seccomp_rule_add_array.argtypes = [ptr, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint, ctypes.POINTER(Argument)]
    seccomp.seccomp_load.argtypes = [ptr]
    seccomp.seccomp_release.argtypes = [ptr]
    context = seccomp.seccomp_init(0x00050000 | errno.EPERM)
    if not context:
        raise OSError("sandbox unavailable")
    calls = ("close munmap mprotect mremap brk madvise clock_gettime setitimer "
             "rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack futex exit exit_group")
    try:
        for call in calls.split():
            number = seccomp.seccomp_syscall_resolve_name(call.encode("ascii"))
            if number < 0 or seccomp.seccomp_rule_add(context, 0x7fff0000, number, 0) != 0:
                raise OSError("sandbox unavailable")
        # SCMP_CMP_EQ for the stdio descriptors and SCMP_CMP_MASKED_EQ for anonymous mappings.
        rules = ((b"read", Argument(0, 4, 0, 0)), (b"write", Argument(0, 4, 1, 0)),
                 (b"mmap", Argument(3, 7, mmap.MAP_ANONYMOUS, mmap.MAP_ANONYMOUS)))
        for call, argument in rules:
            number = seccomp.seccomp_syscall_resolve_name(call)
            if number < 0 or seccomp.seccomp_rule_add_array(context, 0x7fff0000, number, 1, ctypes.byref(argument)) != 0:
                raise OSError("sandbox unavailable")
        if seccomp.seccomp_load(context) != 0:
            raise OSError("sandbox unavailable")
    finally:
        seccomp.seccomp_release(context)


def expired(*_):
    raise TimeoutError


def run_stdio():
    if not sys.platform.startswith("linux"):
        return 1
    signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, MAX_SECONDS)
    try:
        constrain()
        raw = bytearray()
        bound = LIMITS["max_input_bytes"] + 1
        while len(raw) < bound:
            chunk = os.read(0, bound - len(raw))
            if not chunk:
                break
            raw.extend(chunk)
        report = result(raw)
        output = memoryview((json.dumps(report, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
        while output:
            count = os.write(1, output)
            output = output[count:]
        return 0
    except TimeoutError:
        return 124
    except (OSError, ValueError, MemoryError):
        return 1
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)


if __name__ == "__main__":
    sys.exit(run_stdio() if len(sys.argv) == 1 else 2)
