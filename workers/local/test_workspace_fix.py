from contextlib import contextmanager, redirect_stdout
import io
import json
import os
from pathlib import Path
import platform
import socketserver
import tempfile
import threading
import unittest
from unittest.mock import patch

import mission_rpc
import supervisor
import workspace_change as edits
import workspace_fix as fix
import workspace_unittest as runner


OLD = 'def total(values):\n    return sum(values) + 1\n'
NEW = 'def total(values):\n    return sum(values)\n'
GOAL = 'Fix the off-by-one in total. Return exactly sum(values).'
TEST = """import unittest
from project import total
class TotalTest(unittest.TestCase):
    def test_examples(self):
        assert total([]) == 0
        assert total([2, 3]) == 5
"""


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        mission_rpc.serve(self.rfile, self.wfile)


@contextmanager
def owner_socket(path):
    with socketserver.UnixStreamServer(str(path), Handler) as server:
        path.chmod(0o600)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02})
        thread.start()
        try:
            yield
        finally:
            server.shutdown()
            thread.join()


class CodingTests(unittest.TestCase):
    def setUp(self):
        state = tempfile.TemporaryDirectory(dir='/tmp')
        project = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(state.cleanup)
        self.addCleanup(project.cleanup)
        self.root = Path(project.name)
        self.sock = Path(state.name) / 'nogra-supervisor.sock'
        env = patch.dict(os.environ, {'XDG_STATE_HOME': state.name, 'XDG_RUNTIME_DIR': state.name})
        env.start()
        self.addCleanup(env.stop)
        (self.root / 'project.py').write_text(OLD)
        (self.root / 'test_project.py').write_text(TEST)

    def send(self, method, **params):
        return supervisor.dispatch({'version': 1, 'method': method, **params})

    def create(self):
        return self.send('workspace.fix.create', path=str(self.root), filename='project.py', goal=GOAL)['mission_id']

    def prepare(self, mid, new=NEW):
        with patch.object(fix.workspace_suggest, 'generate', return_value=new):
            result = self.send('workspace.fix.resume', mission_id=mid)
        self.assertEqual(result['status'], 'awaiting_approval')
        return result['proposal']['proposal_sha256']

    def test_review_approval_and_retry_are_bound_to_identical_sources(self):
        mid = self.create()
        token = self.prepare(mid)
        with patch.object(runner, 'run', side_effect=AssertionError):
            for bad in (None, '', '0'*64, True):
                if bad is None:
                    resumed = self.send('resume', mission_id=mid)
                    self.assertEqual(resumed, self.send('get', mission_id=mid))
                    self.assertEqual(resumed['status'], 'awaiting_approval')
                    self.assertNotIn('proposal', resumed)
                    with self.assertRaises(ValueError):
                        self.send('workspace.fix.resume', mission_id=mid, approve=None)
                else:
                    with self.assertRaises(ValueError):
                        self.send('workspace.fix.resume', mission_id=mid, approve=bad)
            for name in ('project.py', 'test_project.py'):
                path = self.root / name
                before = path.read_bytes()
                path.write_bytes(before + b'# edit\n')
                result = self.send('workspace.fix.resume', mission_id=mid, approve=token)
                self.assertEqual(result['reason'], 'snapshot_or_approval_changed')
                path.write_bytes(before)

        with patch.object(runner, 'run', return_value={'outcome':'timeout', 'exit':3, 'output':'private output'}) as run:
            blocked = self.send('workspace.fix.resume', mission_id=mid, approve=token)
            self.assertEqual(blocked['reason'], 'baseline_timeout')
            run.assert_called_once()
        copies = []

        def observe(directory):
            path = Path(directory)
            copies.append(path)
            self.assertNotEqual(path, self.root)
            self.assertEqual((path/'test_project.py').read_text(), TEST)
            self.assertEqual((path/'project.py').read_text(), OLD if len(copies) == 1 else NEW)
            return {'outcome':'failed', 'exit':1, 'output':'private traceback'}

        with patch.object(fix.workspace_suggest, 'generate', side_effect=AssertionError), patch.object(
                runner, 'run', side_effect=observe):
            done = self.send('workspace.fix.resume', mission_id=mid, approve=token)
            self.assertEqual(done['reason'], 'candidate_tests_failed')
            self.assertEqual(self.send('workspace.fix.resume', mission_id=mid, approve=token), done)
            self.assertEqual(self.send('workspace.fix.get', mission_id=mid), done)
            with self.assertRaises(ValueError):
                self.send('workspace.fix.resume', mission_id=mid, approve='0'*64)
        self.assertEqual(len(copies), 2)
        self.assertTrue(all(not path.exists() for path in copies))
        self.assertEqual((self.root/'project.py').read_text(), OLD)
        page = self.send('timeline', mission_id=mid)
        self.assertEqual(page['events'][-1]['type'], 'failed')
        for private in (GOAL, 'project.py', 'private', 'sum(values)', str(self.root), token):
            self.assertNotIn(private, json.dumps(page))

    def test_registered_tools_are_owner_pinned_on_prepare_and_approval(self):
        mid = self.create()
        with patch.dict(supervisor.TOOLS['workspace.suggest'], version=2), patch.object(
                fix.workspace_suggest, 'generate', side_effect=AssertionError):
            self.assertEqual(self.send('workspace.fix.resume', mission_id=mid)['reason'], 'suggestion_unavailable')
        token = self.prepare(mid)
        with patch.dict(supervisor.TOOLS['workspace.test'], scope='mission'), patch.object(
                runner, 'run', side_effect=AssertionError):
            self.assertEqual(self.send('workspace.fix.resume', mission_id=mid, approve=token)['status'], 'failed')

    def test_bad_path_file_links_missing_model_and_revoke(self):
        with self.assertRaises(ValueError):
            self.send('workspace.fix.create', path=str(self.root), filename='../project.py', goal=GOAL)
        with self.assertRaises(ValueError):
            self.send('workspace.fix.create', path='/usr/local', filename='project.py', goal=GOAL)
        target = self.root/'project.py'
        target.rename(self.root/'old')
        for link in (lambda: target.symlink_to(self.root/'old'), lambda: os.link(self.root/'old', target)):
            link()
            with patch.object(fix.workspace_suggest, 'generate', side_effect=AssertionError):
                self.assertEqual(self.send('workspace.fix.resume', mission_id=self.create())['reason'], 'workspace_unavailable')
            target.unlink()
        (self.root/'old').rename(target)
        mid = self.create()
        with patch.object(fix.workspace_suggest, 'generate', side_effect=ValueError('Pinned local model unavailable')):
            report = self.send('workspace.fix.resume', mission_id=mid)
        self.assertEqual(report['reason'], 'suggestion_unavailable')
        self.assertIn('Pinned local model', report['detail'])
        token = self.prepare(mid)
        self.send('cancel', mission_id=mid)
        with patch.object(runner, 'run', side_effect=AssertionError):
            self.assertEqual(self.send('workspace.fix.resume', mission_id=mid, approve=token)['status'], 'cancelled')
        self.assertEqual((self.root/'project.py').read_text(), OLD)

    def test_cancel_during_baseline_discards_output_and_skips_candidate(self):
        mid = self.create()
        token = self.prepare(mid)

        def cancel(path):
            self.send('cancel', mission_id=mid)
            return {'outcome': 'failed', 'exit': 1, 'output': 'private late output'}

        with patch.object(runner, 'run', side_effect=cancel) as run:
            report = self.send('workspace.fix.resume', mission_id=mid, approve=token)
            run.assert_called_once()
        self.assertEqual(report['status'], 'cancelled')
        self.assertNotIn('baseline', report)
        self.assertNotIn('candidate', report)
        self.assertEqual(self.send('timeline', mission_id=mid)['events'][-1]['type'], 'cancelled')

    def test_failure_after_apply_preserves_review_and_limits_output(self):
        mid = self.create()
        token = self.prepare(mid)
        results = [{'outcome':'failed','exit':1,'output':'baseline'},
                   {'outcome':'output_limit','exit':4,'output':'x' * runner.OUTPUT_BYTES}]
        with patch.object(runner, 'run', side_effect=results):
            report = self.send('workspace.fix.resume', mission_id=mid, approve=token)
        self.assertEqual(report['reason'], 'candidate_output_limit')
        self.assertEqual(len(report['candidate']['output']), runner.OUTPUT_BYTES)
        self.assertEqual(report['proposal']['base_sha256'], edits.digest(OLD.encode()))
        self.assertEqual((self.root/'project.py').read_text(), OLD)

    def shell(self, args):
        with redirect_stdout(io.StringIO()) as out:
            code = mission_rpc.cli(args)
        return code, json.loads(out.getvalue())

    @unittest.skipUnless(platform.system() == 'Linux' and runner.BWRAP.is_file(), 'requires Linux Bubblewrap')
    def test_real_sandbox_rejects_bad_candidate_in_owner_cli(self):
        with owner_socket(self.sock), patch.object(fix.workspace_suggest, 'generate', return_value=NEW.replace(
                'sum(values)', 'sum(values) - 1')):
            code, proposal = self.shell(['workspace-fix', str(self.root), 'project.py', GOAL])
            self.assertEqual(code, 0)
            code, done = self.shell(['workspace-fix-resume', str(proposal['mission_id']), '--approve',
                                     proposal['proposal']['proposal_sha256']])
            self.assertEqual(code, 1)
            self.assertEqual(done['candidate']['outcome'], 'failed')
            self.assertEqual(runner.run(self.root)['outcome'], 'failed')

    @unittest.skipUnless(os.environ.get('NOGRA_FIX_MODEL_SMOKE') == '1', 'opt-in pinned model and Linux sandbox')
    def test_pinned_model_mission_over_owner_socket(self):
        with owner_socket(self.sock):
            self.assertEqual(self.sock.stat().st_mode & 0o777, 0o600)
            code, preview = self.shell(['workspace-fix', str(self.root), 'project.py', GOAL])
            self.assertEqual(code, 0, preview)
            mid = str(preview['mission_id'])
            self.assertIn('-    return sum(values) + 1', preview['proposal']['diff'])
            code, done = self.shell(['workspace-fix-resume', mid, '--approve', preview['proposal']['proposal_sha256']])
            self.assertEqual(code, 0, done)
            self.assertEqual((done['baseline']['outcome'], done['candidate']['outcome']), ('failed', 'passed'))
            self.assertEqual(self.shell(['workspace-fix-get', mid]), (0, done))
            self.assertEqual(self.shell(['workspace-fix-resume', mid]), (0, done))
            self.assertEqual(runner.run(self.root)['outcome'], 'failed')
            self.assertEqual((self.root/'project.py').read_text(), OLD)
            timeline = self.shell(['timeline', mid])[1]
            print(json.dumps({'mission_id': mid, 'diff': preview['proposal']['diff'],
                              'baseline': 'failed', 'candidate': 'passed', 'original': 'failed',
                              'events': [e['type'] for e in timeline['events']]}))
