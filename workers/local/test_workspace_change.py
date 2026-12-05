import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
import unittest

import workspace_change as edits
import workspace_unittest as runner


class ChangeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        fixture = Path(__file__).with_name('examples') / 'isolated-python'
        self.fixed = (fixture / 'project.py').read_bytes()
        self.original = self.fixed.replace(b'return sum(values)', b'return sum(values) + 1')
        self.assertNotEqual(self.fixed, self.original)
        (self.root / 'project.py').write_bytes(self.original)
        shutil.copyfile(fixture / 'test_project.py', self.root / 'test_project.py')
        self.base = edits.digest(self.original)

    def change(self, *, approval=None):
        return edits.change(self.root, 'project.py', self.base, self.fixed, approval=approval)

    def apply(self):
        preview = self.change()
        result = self.change(approval=preview['proposal_sha256'])
        copy = Path(result['workspace'])
        self.addCleanup(shutil.rmtree, copy)
        return preview, copy

    def test_preview_and_approved_copy(self):
        (self.root / '.env').write_text('private fixture')
        preview, copy = self.apply()
        self.assertIn('-    return sum(values) + 1\n+    return sum(values)\n', preview['diff'])
        self.assertEqual(preview['replacement_sha256'], edits.digest(self.fixed))
        self.assertEqual((self.root / 'project.py').read_bytes(), self.original)
        self.assertEqual((copy / 'project.py').read_bytes(), self.fixed)
        self.assertEqual((copy / 'test_project.py').read_bytes(), (self.root / 'test_project.py').read_bytes())
        self.assertFalse((copy / '.env').exists())
        self.assertEqual(copy.stat().st_mode & 0o777, 0o700)

    def test_rejects_stale_base_and_changed_approval_inputs(self):
        token = self.change()['proposal_sha256']
        with self.assertRaisesRegex(ValueError, 'approved proposal'):
            edits.change(self.root, 'project.py', self.base, self.fixed + b'# different\n', approval=token)
        (self.root / 'test_project.py').write_text('pass')
        with self.assertRaisesRegex(ValueError, 'approved proposal'):
            self.change(approval=token)
        (self.root / 'project.py').write_text('another change')
        with self.assertRaisesRegex(ValueError, 'base SHA'):
            self.change(approval=token)

    def test_approval_is_specific_to_the_project_and_preserves_a_missing_final_newline(self):
        token = self.change()['proposal_sha256']
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
            root = Path(tmp)
            for source in self.root.iterdir():
                shutil.copyfile(source, root / source.name)
            with self.assertRaisesRegex(ValueError, 'approved proposal'):
                edits.change(root, 'project.py', self.base, self.fixed, approval=token)
        replacement = self.fixed.rstrip(b'\n')
        proposal = edits.change(self.root, 'project.py', self.base, replacement)
        self.assertIn('No newline at end of file', proposal['diff'])
        change = edits.change(self.root, 'project.py', self.base, replacement, approval=proposal['proposal_sha256'])
        copy = Path(change['workspace'])
        self.addCleanup(shutil.rmtree, copy)
        self.assertEqual((copy / 'project.py').read_bytes(), replacement)

    def test_requires_existing_regular_single_link_source_inside_project(self):
        for name in ('../other.py', '/etc/test.py', 'sub/test.py', '.hidden.py', 'file.txt', 'absent.py'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                edits.change(self.root, name, self.base, self.fixed)
        with self.assertRaises(ValueError):
            edits.change(self.root.parent, 'project.py', self.base, self.fixed)
        target = self.root / 'project.py'
        target.unlink()
        target.symlink_to(self.root / 'test_project.py')
        with self.assertRaises(OSError):
            self.change()
        target.unlink()
        os.link(self.root / 'test_project.py', target)
        with self.assertRaises(ValueError):
            self.change()

    def test_cli_requires_explicit_approval_and_rejects_oversize_input(self):
        cmd = [sys.executable, '-B', edits.__file__]
        params = [str(self.root), 'project.py', '--base-sha256', self.base]
        result = subprocess.run(cmd + ['apply', *params], input=self.fixed, capture_output=True)
        self.assertEqual(result.returncode, 2)
        result = subprocess.run(cmd + ['preview', *params], input=b'x' * (edits.MAX_SOURCE + 1), capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual((self.root / 'project.py').read_bytes(), self.original)

    @unittest.skipUnless(platform.system() == 'Linux' and runner.BWRAP.is_file(), 'requires Linux Bubblewrap')
    def test_bugfix_passes_in_sandbox_and_source_still_fails(self):
        preview, copy = self.apply()
        self.assertEqual(preview['outcome'], 'proposed')
        original = runner.run(self.root)
        if original['outcome'] == 'unavailable':
            self.skipTest('sandbox unavailable')
        self.assertEqual(original['outcome'], 'failed')
        self.assertEqual(runner.run(copy)['outcome'], 'passed')
        self.assertEqual(runner.run(self.root)['outcome'], 'failed')
