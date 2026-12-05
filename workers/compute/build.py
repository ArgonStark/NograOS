"""Build the fixed local VM host; output lives beside the operator CLI."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parent


def main():
    raw = (ROOT / 'manifest.json').read_bytes()
    profile = json.loads(raw)
    with tempfile.TemporaryDirectory(dir=ROOT) as scratch:
        tmp = Path(scratch)
        fields = {'GUEST_BYTES':'guest_ram_bytes', 'ITERATIONS':'iterations',
                  'CPU_SECONDS':'worker_cpu_seconds', 'WALL_SECONDS':'wall_seconds'}
        limits = []
        for macro, key in fields.items():
            value = profile[key]
            if type(value) is not int or value <= 0:
                raise ValueError(f'Invalid compiled limit: {key}')
            limits.append(f'#define {macro} {value}')
        limits.append(f'#define MANIFEST_HASH "{hashlib.sha256(raw).hexdigest()}"')
        (tmp/'lease_limits.h').write_text('\n'.join(limits) + '\n')
        native = tmp/'compute-vm'
        cmd = ['cc', '-O2', '-Wall', '-Wextra', '-Werror', '-pthread', '-I', str(tmp),
               str(ROOT/'native.c'), str(ROOT/'guest.S'), '-o', str(native)]
        if (platform.system(), platform.machine()) == ('Darwin', 'arm64'):
            subprocess.run(cmd + ['-framework','Hypervisor'], check=True)
            entitlements = tmp/'entitlements.plist'
            entitlements.write_text('<plist version="1.0"><dict><key>com.apple.security.hypervisor</key><true/></dict></plist>')
            subprocess.run(['codesign', '--force', '--sign', '-', '--entitlements', str(entitlements), str(native)], check=True)
        elif (platform.system(), platform.machine()) == ('Linux','x86_64'):
            subprocess.run(cmd, check=True)
        else:
            raise SystemExit('Requires Linux x86-64 KVM or Apple Silicon Hypervisor.framework.')
        os.replace(native, ROOT/'compute-vm')


if __name__ == '__main__':
    main()
