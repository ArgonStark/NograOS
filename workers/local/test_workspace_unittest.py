from pathlib import Path
import platform
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import workspace_unittest as runner


class RunnerTests(unittest.TestCase):
    def setUp(self):
        project = tempfile.TemporaryDirectory(dir='/tmp', prefix='nogra-example-')
        self.addCleanup(project.cleanup)
        self.project = Path(project.name)

    def test_missing_backend_never_runs_host_python(self):
        (self.project / 'test_project.py').write_text('raise RuntimeError("never imported")')
        with patch.object(runner, 'BWRAP', self.project / 'no-backend'), patch.object(runner, 'run_sandbox') as execute:
            self.assertEqual(runner.run(self.project), {'outcome': 'unavailable', 'exit': 2, 'output': ''})
            execute.assert_not_called()

    def test_snapshot_rejects_external_sources_and_ignores_non_python_files(self):
        (self.project / 'test_project.py').write_text('pass')
        (self.project / '.env').write_text('QA_SENTINEL')
        with tempfile.TemporaryDirectory() as dest:
            runner.snapshot(self.project, Path(dest))
            self.assertEqual([p.name for p in Path(dest).iterdir()], ['test_project.py'])
            (self.project / 'outside.py').symlink_to('/etc/passwd')
            with self.assertRaises((ValueError, OSError)):
                runner.snapshot(self.project, Path(dest))
            with self.assertRaises(ValueError):
                runner.snapshot(Path('/'), Path(dest))

    @unittest.skipUnless(platform.system() == 'Linux' and runner.BWRAP.is_file(), 'requires Bubblewrap on Linux')
    def test_real_sandbox(self):
        template = 'import unittest\nclass Case(unittest.TestCase):\n    def test_example(self):\n'
        target = self.project / 'test_project.py'
        target.write_text(template + '        self.assertEqual(4, 4)\n')
        probe = subprocess.run([runner.BWRAP, '--unshare-user', '--unshare-all', '--disable-userns',
                                '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
                                '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true'],
                               stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
        if probe.returncode:
            self.skipTest('Bubblewrap user namespaces unavailable')
        initial = runner.run(self.project)
        self.assertEqual(initial['outcome'], 'passed', initial)
        (self.project / '.env').write_text('QA_SENTINEL')
        cases = [
            ('failed', 'self.fail("deliberate failure")'),
            ('passed', """import os, socket
self.assertNotIn('USER', os.environ)
self.assertFalse(any(os.path.exists(p) for p in ('/home', '/root', '/etc', '/proc', '/sys', '/project/.env')))
with self.assertRaises(PermissionError): socket.socket()
with self.assertRaises(PermissionError): os.fork()
with self.assertRaises(OSError): open('/project/result.txt', 'w')
with open('/tmp/test', 'w') as f: f.write('ok')"""),
            ('timeout', 'while True: pass'),
            ('output_limit', 'import os; os.write(1, bytes([255]) * 100000)'),
        ]
        for expected, body in cases:
            with self.subTest(expected=expected):
                target.write_text(template + ''.join('        ' + line + '\n' for line in body.splitlines()))
                result = runner.run(self.project)
                self.assertEqual((result['outcome'], result['exit']), (expected, runner.EXIT[expected]), result)
                self.assertLessEqual(len(result['output'].encode()), runner.OUTPUT_BYTES)
        target.write_text('import unittest')
        self.assertEqual(runner.run(self.project)['outcome'], 'invalid_project')
