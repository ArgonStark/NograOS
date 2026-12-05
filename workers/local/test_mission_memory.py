from contextlib import closing, redirect_stdout
import io
import json
import os
from pathlib import Path
import socket
import socketserver
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import agent_terminal as terminal
import mission_rpc
import supervisor
from test_tool_registry import owner_socket


def send(method, **params):
    return supervisor.dispatch({'version': 1, 'method': method, **params})


class FreshService(socketserver.BaseRequestHandler):
    def handle(self):
        # Like Accept=yes, each connection gets a fresh --serve process and database connection.
        subprocess.run([sys.executable, '-B', mission_rpc.__file__, '--serve'], stdin=self.request, stdout=self.request,
                       check=True, timeout=15)


class MemoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(os.environ, {'XDG_STATE_HOME': tmp.name, 'XDG_RUNTIME_DIR': tmp.name})
        env.start()
        self.addCleanup(env.stop)

    def test_fts_retrieves_checkpoint_across_failure_fresh_handlers_and_retry(self):
        mid = send('create', goal='Private maintenance review', document='Private attachment marker.',
                   allow_tools=['disk', 'summary'])['mission_id']
        send('create', goal='Unrelated budget', allow_tools=[])
        with patch.object(supervisor, 'structured_reply', side_effect=[
                {'tasks': ['disk','summary']}, {'summary': 'x', 'evidence': 'incorrect'}]):
            self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
        path = self.root / 'nogra-supervisor.sock'
        with socketserver.UnixStreamServer(str(path), FreshService) as server:
            path.chmod(0o600)
            thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02})
            thread.start()
            try:
                def recall():
                    with redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(mission_rpc.cli(['memory-search', 'maintenance review']), 0)
                    return json.loads(out.getvalue())['matches']
                first, = recall()
                self.assertEqual((first['source'], first['mission_id'], first['status']), ('supervisor', mid, 'failed'))
                self.assertEqual(recall(), [first])
                disk, summary = first['checkpoint']['children']
                self.assertEqual((disk['state'], summary['state'], summary['result']), ('completed', 'failed', None))
                self.assertGreater(disk['result']['total_bytes'], 0)
                self.assertNotIn('attachment marker', json.dumps(first))
                with patch.object(supervisor.terminal, 'measure', side_effect=AssertionError), patch.object(
                        supervisor, 'structured_reply', return_value={'summary':'An owner note.', 'evidence':'Private'}):
                    self.assertEqual(send('resume', mission_id=mid)['status'], 'completed')
                final, = recall()
                self.assertEqual(disk, final['checkpoint']['children'][0])
                self.assertGreater(final['checkpoint']['last_event_seq'], first['checkpoint']['last_event_seq'])
                self.assertEqual(mission_rpc.call('resume', mission_id=mid)['status'], 'completed')
                self.assertEqual(recall(), [final])
                self.assertEqual(mission_rpc.call('memory.search', query='maintenance OR budget')['matches'], [])
                self.assertEqual(mission_rpc.call('memory.search', query='attachment marker')['matches'], [])
            finally:
                server.shutdown()
                thread.join()

    def test_legacy_and_partially_indexed_database_is_read_without_migration(self):
        with closing(terminal.open_history()) as db, db:
            db.execute("INSERT INTO missions VALUES(1,100,'کد Cortex','completed','')")
            db.execute("INSERT INTO subtasks VALUES(1,0,'disk',?)", (json.dumps({'total_bytes': 123}),))
            db.executescript(supervisor.SCHEMA)
            db.execute("INSERT INTO supervisor_goals VALUES(1,'CORTEX private',NULL,'[]',101,999,'new','')")
            db.execute('DROP TABLE supervisor_events')
            db.execute('DROP TABLE supervisor_search')
            path = Path(db.execute('PRAGMA database_list').fetchone()[2])
        for indexed in (False, True):
            if indexed:
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute('CREATE VIRTUAL TABLE supervisor_search USING fts5(goal)')
                    db.execute("INSERT INTO supervisor_search(rowid,goal) VALUES(2,'unrelated')")
            before = path.read_bytes(), path.stat().st_mtime_ns
            matches = send('memory.search', query='cortex')['matches']
            self.assertEqual([(m['source'], m['mission_id']) for m in matches], [('supervisor',1), ('agent_terminal',1)])
            self.assertEqual(matches[0]['checkpoint'], {'last_event_seq': None, 'children': []})
            self.assertEqual(matches[1]['checkpoint']['children'], [
                {'position':0, 'tool':'disk', 'state':None, 'result':{'total_bytes':123}}])
            self.assertIsNone(matches[1]['checkpoint']['last_event_seq'])
            self.assertEqual(before, (path.read_bytes(), path.stat().st_mtime_ns))

    @unittest.skipUnless(os.environ.get('NOGRA_MODEL_STATUS_SMOKE') == '1', 'opt-in configured Linux loopback profile')
    def test_installed_profile_and_disconnected_port_through_shell(self):
        with owner_socket(self.root):
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(mission_rpc.cli(['model-status', '--output-tokens', '256']), 0, out.getvalue())
            ready = json.loads(out.getvalue())
            self.assertEqual((ready['status'], ready['ready_slots'], ready['context_tokens'], ready['max_prompt_tokens']),
                             ('ready', 1, 4096, 3840))
            self.assertGreater(ready['memory']['host_available_bytes'], 0)
            with socket.socket() as offline:
                offline.bind(('127.0.0.1', 0))
                with patch.dict(os.environ, {'NOGRA_AGENT_MODEL_PORT': str(offline.getsockname()[1])}), redirect_stdout(
                        io.StringIO()) as out:
                    self.assertEqual(mission_rpc.cli(['model-status']), 1)
            unavailable = json.loads(out.getvalue())
            self.assertIsNone(unavailable['context_tokens'])
            print(json.dumps({'model_id': ready['model_id'], 'profile_sha256': ready['profile_sha256'],
                              'context_tokens': ready['context_tokens'], 'max_prompt_tokens': ready['max_prompt_tokens'],
                              'reserved_output_tokens': ready['reserved_output_tokens'], 'offline': unavailable['reason']}))

    def test_owner_boundary_no_database_no_model_and_unknown_inputs(self):
        with patch.object(supervisor, 'structured_reply', side_effect=AssertionError):
            for params in ({}, {'query':' '}, {'query':'x'*513}, {'query':'private', 'database':'/tmp/other'}):
                with self.subTest(params=params), self.assertRaises(ValueError):
                    send('memory.search', **params)
            self.assertEqual(send('memory.search', query='private'), {'matches': []})
            self.assertEqual(list(self.root.iterdir()), [])
            send('create', goal='Private mission')
            with patch.object(terminal.os, 'getuid', return_value=os.getuid()+1), self.assertRaisesRegex(ValueError, 'private'):
                send('memory.search', query='private')
            history = self.root/'nograos/agent-terminal/missions.sqlite3'
            history.chmod(0o644)
            with self.assertRaisesRegex(ValueError, 'private'):
                send('memory.search', query='private')
