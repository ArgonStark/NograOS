"""Trusted unittest entry point mounted in the disposable Bubblewrap namespace."""
import ctypes
import errno
import resource
import sys
import unittest


def constrain():
    for limit, value in ((resource.RLIMIT_AS, 256 * 1024**2), (resource.RLIMIT_FSIZE, 4 * 1024**2),
                         (resource.RLIMIT_NOFILE, 64), (resource.RLIMIT_CORE, 0)):
        resource.setrlimit(limit, (value, value))
    # Install before project imports. Disallow sockets, child processes and namespace changes.
    sc = ctypes.CDLL('libseccomp.so.2')
    ptr = ctypes.c_void_p
    sc.seccomp_init.argtypes = [ctypes.c_uint32]
    sc.seccomp_init.restype = ptr
    sc.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    sc.seccomp_rule_add.argtypes = [ptr, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    sc.seccomp_load.argtypes = [ptr]
    sc.seccomp_release.argtypes = [ptr]
    ctx = sc.seccomp_init(0x00050000 | errno.EPERM)
    if not ctx:
        raise OSError('seccomp initialization failed')
    calls = ('read write readv writev close fstat newfstatat statx lseek pread64 openat getdents64 '
             'readlink readlinkat access faccessat faccessat2 getcwd chdir fcntl ioctl dup dup2 dup3 '
             'mmap munmap mprotect mremap madvise brk getrandom clock_gettime clock_nanosleep nanosleep '
             'rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack getpid getppid gettid getuid geteuid '
             'getgid getegid uname futex sched_yield getrusage times umask mkdir mkdirat unlink unlinkat '
             'rmdir rename renameat renameat2 ftruncate fsync chmod fchmod utimensat exit exit_group')
    try:
        for call in calls.split():
            nr = sc.seccomp_syscall_resolve_name(call.encode())
            if nr < 0 or sc.seccomp_rule_add(ctx, 0x7fff0000, nr, 0) != 0:
                raise OSError('seccomp rule unavailable')
        if sc.seccomp_load(ctx) != 0:
            raise OSError('seccomp unavailable')
    finally:
        sc.seccomp_release(ctx)


if __name__ == '__main__':
    try:
        constrain()
    except (OSError, ValueError, AttributeError):
        sys.exit(23)
    print('NOGRA-UT-READY', flush=True)
    sys.path.insert(0, '/project')
    tests = unittest.defaultTestLoader.discover('/project', pattern='test_project.py')
    if not tests.countTestCases():
        sys.exit(22)
    result = unittest.TextTestRunner().run(tests)
    sys.exit(20 if result.wasSuccessful() else 21)
