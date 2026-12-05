from contextlib import closing, redirect_stdout
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import mission_rpc
import supervisor


class TimelineTests(unittest.TestCase):
    def setUp(self):
        state = tempfile.TemporaryDirectory()
        self.addCleanup(state.cleanup)
        self.root = Path(state.name)
        env = patch.dict(os.environ, {'XDG_STATE_HOME': state.name})
        env.start()
        self.addCleanup(env.stop)

    def send(self, method, **params):
        return supervisor.dispatch({'version': 1, 'method': method, **params})

    def events(self, mid, after=0):
        return self.send('timeline', mission_id=mid, after=after)['events']

    def test_completed_checkpoints_survive_failure_and_recovery(self):
        mid = self.send('create', goal='PRIVATE GOAL', document='PRIVATE DOCUMENT',
                        allow_tools=['disk', 'summary'])['mission_id']
        with patch.object(supervisor, 'structured_reply', side_effect=[
                {'tasks': ['disk', 'summary']}, {'summary': 'PRIVATE RESULT', 'evidence': 'not in source'}]):
            self.assertEqual(self.send('resume', mission_id=mid)['status'], 'failed')
        first = self.events(mid)
        self.assertEqual([e['type'] for e in first], ['created', 'started', 'planned', 'child_started',
                         'child_completed', 'child_started', 'child_failed', 'failed'])
        self.assertEqual(first[-1]['reason'], 'execution_error')
        with patch.object(supervisor.terminal, 'measure', side_effect=AssertionError), patch.object(
                supervisor, 'structured_reply', return_value={'summary': 'PRIVATE RESULT', 'evidence': 'PRIVATE'}):
            snapshot = self.send('resume', mission_id=mid)
        self.assertEqual(snapshot['status'], 'completed')
        with patch.object(mission_rpc, 'call', side_effect=self.send), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(mission_rpc.cli(['timeline', str(mid), '--after', str(first[-1]['seq'])]), 0)
        page = json.loads(out.getvalue())
        self.assertEqual([e['type'] for e in page['events']], ['recovery_started', 'child_started',
                                                              'child_completed', 'completed'])
        graph = {a['id']: a['capabilities'][0] for a in snapshot['agents']}
        events = self.events(mid)
        for event in events:
            self.assertEqual(set(event), {'seq', 'at_unix_s', 'type', 'child_id', 'tool', 'reason'})
            if event['type'].startswith('child_'):
                self.assertEqual(event['tool'], graph[event['child_id']])
            else:
                self.assertIsNone(event['child_id'])
                self.assertIsNone(event['tool'])
        self.assertNotIn('PRIVATE', json.dumps(events))
        self.assertEqual(self.send('resume', mission_id=mid), snapshot)
        self.assertEqual(self.send('cancel', mission_id=mid), snapshot)
        self.assertEqual(self.events(mid), events)

    def test_revocation_discards_late_result_and_grant_rejection_creates_no_child_events(self):
        mid = self.send('create', goal='Check disk', allow_tools=['disk'])['mission_id']

        def revoke_during_read(*_):
            self.send('cancel', mission_id=mid)
            return {'secret': 'late result'}

        with patch.object(supervisor, 'structured_reply', return_value={'tasks': ['disk']}), patch.object(
                supervisor, 'execute_tool', side_effect=revoke_during_read):
            self.assertEqual(self.send('resume', mission_id=mid)['status'], 'cancelled')
        events = self.events(mid)
        self.assertEqual([e['type'] for e in events], ['created', 'started', 'planned', 'child_started', 'cancelled'])
        self.assertEqual(events[-1]['reason'], 'owner_revoked')
        self.send('cancel', mission_id=mid)
        self.assertEqual(self.events(mid), events)
        denied = self.send('create', goal='Hardware acceptance', allow_tools=['disk'])['mission_id']
        with patch.object(supervisor, 'structured_reply', return_value={'tasks': ['memory']}), patch.object(
                supervisor, 'execute_tool', side_effect=AssertionError):
            self.assertEqual(self.send('resume', mission_id=denied)['status'], 'failed')
        denied_events = self.events(denied)
        self.assertEqual([e['type'] for e in denied_events], ['created', 'started', 'failed'])
        self.assertEqual(denied_events[-1]['reason'], 'invalid_capability')
        self.assertNotIn('memory', json.dumps(denied_events))

    def test_result_and_event_rollback_together_then_recover(self):
        mid = self.send('create', goal='disk', allow_tools=['disk'])['mission_id']
        with closing(supervisor.terminal.open_history()) as db, db:
            db.execute("CREATE TRIGGER stop_event BEFORE INSERT ON supervisor_events WHEN NEW.type='child_completed' "
                       "BEGIN SELECT RAISE(ABORT,'fixture interrupt'); END")
        with patch.object(supervisor, 'structured_reply', return_value={'tasks': ['disk']}), self.assertRaises(
                sqlite3.IntegrityError):
            self.send('resume', mission_id=mid)
        state = self.send('get', mission_id=mid)
        self.assertEqual((state['agents'][0]['status'], state['agents'][0]['result']), ('running', None))
        self.assertEqual(self.events(mid)[-1]['type'], 'child_started')
        with closing(supervisor.terminal.open_history()) as db, db:
            db.execute('DROP TRIGGER stop_event')
        with patch.object(supervisor, 'structured_reply', side_effect=AssertionError):
            self.assertEqual(self.send('resume', mission_id=mid)['status'], 'completed')
        self.assertEqual([e['type'] for e in self.events(mid)[-4:]],
                         ['recovery_started', 'child_started', 'child_completed', 'completed'])

    def test_legacy_reads_never_reconstruct_missing_events(self):
        with self.assertRaisesRegex(ValueError, 'Unknown mission'):
            self.send('timeline', mission_id=1)
        self.assertEqual(list(self.root.iterdir()), [])
        old = self.send('create', goal='legacy marker')
        mid = old['mission_id']
        with closing(supervisor.terminal.open_history()) as db, db:
            db.execute('DROP TABLE supervisor_events')
        self.assertEqual(self.send('timeline', mission_id=mid), {
            'mission_id': mid, 'events': [], 'next_after': 0, 'has_more': False})
        with closing(supervisor.terminal.open_history(read_only=True)) as db:
            self.assertIsNone(db.execute("SELECT name FROM sqlite_schema WHERE name='supervisor_events'").fetchone())
        self.assertEqual(self.send('get', mission_id=mid), old)
        self.assertEqual(self.send('list'), [old])
        self.assertEqual(self.send('recall', query='legacy'), [old])
        self.assertEqual(self.events(mid), [])
        self.send('cancel', mission_id=mid)
        self.assertEqual([e['type'] for e in self.events(mid)], ['cancelled'])

    def test_order_and_pagination_when_timestamps_tie(self):
        with patch.object(supervisor.time, 'time', return_value=100), patch.object(
                supervisor, 'structured_reply', return_value={'tasks': ['memory']}):
            mid = self.send('create', goal='disk', allow_tools=['disk'])['mission_id']
            other = self.send('create', goal='other')['mission_id']
            for _ in range(52):
                self.send('resume', mission_id=mid)
        page = self.send('timeline', mission_id=mid)
        self.assertTrue(page['has_more'])
        self.assertEqual(page['next_after'], 100)
        tail = self.send('timeline', mission_id=mid, after=page['next_after'])
        self.assertFalse(tail['has_more'])
        self.assertEqual(tail['next_after'], 105)
        self.assertEqual([e['seq'] for e in page['events']+tail['events']], list(range(1,106)))
        self.assertTrue(all(e['at_unix_s'] == 100 for e in page['events']+tail['events']))
        self.assertEqual(self.events(mid, 105), [])
        self.assertEqual(len(self.events(other)), 1)
        for cursor in (True, '1', -1, 2**63):
            with self.subTest(cursor=cursor), self.assertRaises(ValueError):
                self.send('timeline', mission_id=mid, after=cursor)

    def test_expired_and_unsupported_reasons(self):
        empty = self.send('create', goal='none', allow_tools=[])['mission_id']
        self.assertEqual(self.send('resume', mission_id=empty)['status'], 'unsupported')
        self.assertEqual([e['type'] for e in self.events(empty)], ['created', 'started', 'unsupported'])
        with patch.object(supervisor.time, 'time', return_value=100):
            mid = self.send('create', goal='disk', lifetime=1)['mission_id']
        with patch.object(supervisor.time, 'time', return_value=102):
            self.assertEqual(self.send('resume', mission_id=mid)['status'], 'cancelled')
        self.assertEqual(self.events(mid)[-1]['reason'], 'deadline_expired')
