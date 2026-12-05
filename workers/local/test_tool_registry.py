from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import socketserver
import stat
import tempfile
import threading
import unittest
from unittest.mock import patch

import mission_rpc
import supervisor


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        mission_rpc.serve(self.rfile, self.wfile)


@contextmanager
def owner_socket(root):
    path = root / 'nogra-supervisor.sock'
    with socketserver.UnixStreamServer(str(path), Handler) as server:
        path.chmod(0o600)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02})
        thread.start()
        try:
            yield path
        finally:
            server.shutdown()
            thread.join()


class RegistryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(os.environ, {'XDG_STATE_HOME': tmp.name, 'XDG_RUNTIME_DIR': tmp.name})
        env.start()
        self.addCleanup(env.stop)

    def send(self, method, **params):
        return supervisor.dispatch({'version': 1, 'method': method, **params})

    def test_closed_owner_inputs_and_version_checked_before_backend(self):
        with patch.object(supervisor, 'inspect_workspace', side_effect=AssertionError):
            for args in ({}, {'path': 99}, {'path': '/tmp', 'goal': 'unrequested'},
                         *({'path': '/tmp', 'tool_version': v} for v in (2, True, 1.0, None, '1'))):
                with self.subTest(args=args), self.assertRaises(supervisor.InvalidCapability):
                    self.send('workspace.inspect', **args)
        with self.assertRaises(supervisor.InvalidCapability):
            self.send('disk')
        with self.assertRaises(ValueError):
            self.send('unregistered')
        descriptor = next(t for t in self.send('tools.list') if t['id'] == 'workspace.inspect')
        descriptor['input_fields'].clear()
        result = self.send('workspace.inspect', path=str(self.root), tool_version=1)
        self.assertEqual(set(result), set(descriptor['output_fields']))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_owner_socket_registry_success_and_denial_timeline(self):
        call = mission_rpc.call
        with owner_socket(self.root) as sock:
            self.assertEqual(stat.S_IMODE(sock.stat().st_mode), 0o600)
            tools = {t['id']: t for t in call('tools.list')}
            self.assertEqual({k for k, t in tools.items() if t['scope'] == 'mission'}, {'disk', 'memory', 'summary'})
            for entry in tools.values():
                self.assertEqual(entry['version'], 1)
                timeout = supervisor.wikipedia_search.WALL_TIMEOUT_S if entry['id'] == 'research.wikipedia' else None
                self.assertEqual(entry['limits']['wall_timeout_s'], timeout)
                self.assertIsInstance(entry['input_fields'], dict)
                self.assertTrue(entry['output_fields'])
            self.assertEqual(tools['summary']['limits']['model_io_timeout_s'], supervisor.terminal.MODEL_IO_TIMEOUT_S)
            self.assertEqual(tools['workspace.test']['limits']['child_timeout_s'], supervisor.workspace_unittest.TIMEOUT)
            self.assertEqual(tools['service.discover']['data_boundary']['sent_fields'], ['query'])
            self.assertEqual(tools['research.wikipedia']['data_boundary'], {
                'class': 'explicit_public_query', 'destination': 'en.wikipedia.org', 'sent_fields': ['query'],
            })
            with patch.object(supervisor.wikipedia_search, 'search', return_value={'status': 'empty', 'results': []}) as wiki:
                self.assertEqual(call('research.wikipedia', query='GNOME')['status'], 'empty')
            wiki.assert_called_once_with('GNOME')
            created = call('create', goal='Inspect disk', allow_tools=['disk', 'summary'], document='PRIVATE note')
            mid = created['mission_id']
            with patch.object(supervisor, 'structured_reply', return_value={'tasks': ['disk']}) as model, patch.object(
                    supervisor, 'execute_tool', wraps=supervisor.execute_tool) as execute:
                done = call('resume', mission_id=mid)
            execute.assert_called_once_with('disk', None)
            self.assertNotIn('PRIVATE', repr(model.call_args))
            self.assertEqual(done['status'], 'completed')
            self.assertEqual(set(done['agents'][0]['result']), set(tools['disk']['output_fields']))
            self.assertGreater(done['agents'][0]['result']['total_bytes'], 0)
            events = call('timeline', mission_id=mid)['events']
            self.assertEqual([e['type'] for e in events], [
                'created', 'started', 'planned', 'child_started', 'child_completed', 'completed'])
            self.assertEqual(events[4]['child_id'], done['agents'][0]['id'])
            self.assertEqual(events[4]['tool'], 'disk')
            denied = call('create', goal='Inspect resources', allow_tools=['disk'])['mission_id']
            with patch.object(supervisor, 'structured_reply', return_value={'tasks': ['memory']}), patch.object(
                    supervisor, 'execute_tool', side_effect=AssertionError):
                self.assertEqual(call('resume', mission_id=denied)['status'], 'failed')
            events = call('timeline', mission_id=denied)['events']
            self.assertEqual([e['type'] for e in events], ['created', 'started', 'failed'])
            self.assertEqual(events[-1]['reason'], 'invalid_capability')
            db = self.root / 'nograos/agent-terminal/missions.sqlite3'
            self.assertEqual(stat.S_IMODE(db.stat().st_mode), 0o600)
            with patch.object(supervisor.terminal.os, 'getuid', return_value=db.stat().st_uid + 1):
                with self.assertRaisesRegex(ValueError, 'private'):
                    call('get', mission_id=mid)
            db.chmod(0o644)
            with self.assertRaisesRegex(ValueError, 'private'):
                call('timeline', mission_id=mid)

    def test_legacy_string_grants_pin_v1_on_planning_and_checkpoint_recovery(self):
        mid = self.send('create', goal='Read the disk', allow_tools=['disk'])['mission_id']
        with closing(supervisor.terminal.open_history()) as db, db:
            db.execute('DROP TABLE supervisor_events')
        self.assertEqual(self.send('timeline', mission_id=mid)['events'], [])
        with patch.dict(supervisor.TOOLS['disk'], version=2), patch.object(
                supervisor, 'structured_reply', side_effect=AssertionError):
            self.assertEqual(self.send('resume', mission_id=mid)['status'], 'failed')
        with closing(supervisor.terminal.open_history()) as db, db:
            db.execute("INSERT INTO supervisor_agents VALUES(?,1,'disk','pending',NULL)", (mid,))
        with patch.dict(supervisor.TOOLS['disk'], version=2), patch.object(
                supervisor, 'execute_tool', side_effect=AssertionError):
            self.assertEqual(self.send('resume', mission_id=mid)['status'], 'failed')
        self.assertEqual(self.send('timeline', mission_id=mid)['events'][-1]['reason'], 'invalid_capability')
        self.assertEqual(self.send('resume', mission_id=mid)['status'], 'completed')

    def test_descriptor_effect_and_destination_must_fit_local_read_grant(self):
        for drift in ({'effect': 'execute'}, {'data_boundary': {'destination': 'hol_registry'}}):
            mid = self.send('create', goal='Inspect disk', allow_tools=['disk'])['mission_id']
            with self.subTest(drift=drift), patch.dict(supervisor.TOOLS['disk'], drift), patch.object(
                    supervisor, 'structured_reply', side_effect=AssertionError), patch.object(
                    supervisor, 'execute_tool', side_effect=AssertionError):
                self.assertEqual(self.send('resume', mission_id=mid)['status'], 'failed')
                self.assertEqual(self.send('timeline', mission_id=mid)['events'][-1]['reason'], 'invalid_capability')

    def test_whole_recovered_plan_checked_before_first_child(self):
        for unexpected in ('service.discover', 'unknown', 'memory', 'disk'):
            mid = self.send('create', goal='Inspect disk', allow_tools=['disk'])['mission_id']
            with closing(supervisor.terminal.open_history()) as db, db:
                db.executemany("INSERT INTO supervisor_agents VALUES(?,?,?,'pending',NULL)",
                               [(mid, 1, 'disk'), (mid, 2, unexpected)])
            with self.subTest(unexpected=unexpected), patch.object(supervisor, 'execute_tool', side_effect=AssertionError):
                self.assertEqual(self.send('resume', mission_id=mid)['status'], 'failed')
                events = self.send('timeline', mission_id=mid)['events']
                self.assertEqual([e['type'] for e in events], ['created', 'started', 'failed'])
                self.assertEqual(events[-1]['reason'], 'invalid_capability')

    def test_bad_stored_grants_never_reach_model_or_tool(self):
        for grants in (['workspace.inspect'], ['summary'], ['unknown'], 'disk', ['disk', 'disk']):
            mid = self.send('create', goal='Inspect disk')['mission_id']
            with closing(supervisor.terminal.open_history()) as db, db:
                db.execute('UPDATE supervisor_goals SET allowed=? WHERE id=?', (json.dumps(grants), mid))
            with self.subTest(grants=grants), patch.object(supervisor, 'plan', side_effect=AssertionError), patch.object(
                    supervisor, 'execute_tool', side_effect=AssertionError):
                self.assertEqual(self.send('resume', mission_id=mid)['status'], 'failed')
                self.assertEqual(self.send('timeline', mission_id=mid)['events'][-1]['reason'], 'invalid_capability')
