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

    def test_explicit_task_scope_is_filtered_before_search_and_separate_from_private(self):
        import mission_memory
        private = send('create', goal='Private مشترک')['mission_id']
        task = send('create', goal='كارهاي\u200cمشترک', memory_scope='task')['mission_id']
        other = send('create', goal='Do not inspect this goal', memory_scope='task')['mission_id']
        # Legacy supervisor/terminal IDs can coincide. A terminal record is always private.
        with closing(terminal.open_history()) as db, db:
            db.execute("INSERT INTO missions VALUES(?,200,'Private legacy مشترک','completed','')", (task,))
        norm = mission_memory.normalized
        def allowed_only(text):
            self.assertNotIn(text, ['Private مشترک', 'Do not inspect this goal', 'Private legacy مشترک'])
            return norm(text)
        with patch.object(mission_memory, 'normalized', side_effect=allowed_only):
            for query in ('کارهای مشترک', 'كارهاي مشترک', 'کارهای\u200cمشترک'):
                match, = send('memory.search', query=query, scope='task', mission_id=task)['matches']
                self.assertEqual((match['source'], match['mission_id'], match['memory_scope'],
                                  match['match_reason'], match['matched_field']),
                                 ('supervisor', task, 'task', 'normalized_literal', 'goal'))
                self.assertEqual(match['goal'], 'كارهاي\u200cمشترک')
        self.assertEqual(len(send('memory.search', query='مشترک', scope='private')['matches']), 2)
        self.assertEqual(len(send('memory.search', query='مشترک')['matches']), 3)
        self.assertEqual(send('memory.search', query='مشترک', scope='task', mission_id=other)['matches'], [])
        for fields in ({'scope':'task','mission_id':private}, {'scope':'task','mission_id':999},
                       {'scope':'task','mission_id':True}, {'scope':'task'}, {'scope':'private','mission_id':private},
                       {'scope':'project'}, {'scope':'public'}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                send('memory.search', query='مشترک', **fields)
        with self.assertRaises(ValueError):
            send('create', goal='Try task scope from a goal', memory_scope='project')
        send('cancel', mission_id=other)
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            send('memory.search', query='مشترک', scope='task', mission_id=other)
        with closing(terminal.open_history(existing=True)) as db, db:
            db.execute('UPDATE supervisor_goals SET deadline=1 WHERE id=?',(task,))
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            send('memory.search', query='مشترک', scope='task', mission_id=task)
        self.assertEqual(len(send('memory.search', query='مشترک')['matches']), 3)

    def test_incomplete_or_stale_fts_and_fresh_reader(self):
        mid = send('create', goal='مرکز را بررسی کن café', memory_scope='task')['mission_id']
        with owner_socket(self.root):
            with redirect_stdout(io.StringIO()) as out:
                mission_rpc.cli(['memory-search','cafe','--scope','task','--mission-id',str(mid)])
            self.assertEqual(json.loads(out.getvalue())['matches'][0]['match_reason'], 'fts_phrase')
        with closing(terminal.open_history()) as db, db:
            db.execute('UPDATE supervisor_search SET goal=? WHERE rowid=?', ('orphaned secret phrase',mid))
        self.assertEqual(send('memory.search', query='orphaned secret')['matches'], [])
        first, = send('memory.search', query='بررسي كن', scope='task', mission_id=mid)['matches']
        self.assertEqual(first['checkpoint']['last_event_seq'], 1)
        request = {'version':1,'method':'memory.search','scope':'task','mission_id':mid,'query':'بررسي كن'}
        result = subprocess.run([sys.executable,'-B',mission_rpc.__file__,'--serve'],input=json.dumps(request)+'\n',
                                text=True, capture_output=True, check=True)
        self.assertEqual(json.loads(result.stdout)['result']['matches'], [first])

    def test_cli_creates_the_scope_and_fresh_socket_processes_preserve_it(self):
        path = self.root / 'nogra-supervisor.sock'
        with socketserver.UnixStreamServer(str(path), FreshService) as server:
            path.chmod(0o600)
            thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02})
            thread.start()
            try:
                def cli(*args):
                    with redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(mission_rpc.cli(list(args)), 0)
                    return json.loads(out.getvalue())
                initial = cli('create', 'کارهای\u200cخصوصی', '--memory-scope','task','--allow-tool','disk')
                mid = str(initial['mission_id'])
                other = cli('create', 'کارهای خصوصی')
                scoped = cli('memory-search','كارهاي خصوصي','--scope','task','--mission-id',mid)
                only, = scoped['matches']
                self.assertEqual((only['mission_id'], only['checkpoint']['last_event_seq']), (int(mid), 1))
                self.assertEqual(cli('memory-search','كارهاي خصوصي','--scope','task','--mission-id',mid), scoped)
                cli('cancel',mid)
                with self.assertRaisesRegex(ValueError, 'unavailable'):
                    cli('memory-search','كارهاي خصوصي','--scope','task','--mission-id',mid)
                cli('memory-forget','supervisor',mid)
                private, = cli('memory-search','كارهاي خصوصي')['matches']
                self.assertEqual(private['mission_id'], other['mission_id'])
            finally:
                server.shutdown()
                thread.join()

    def test_owner_forget_clears_only_the_finished_source_and_preserves_audit_and_guard(self):
        mid = send('create', goal='Sensitive secret', document='Sensitive attachment.',
                   memory_scope='task', allow_tools=['summary'])['mission_id']
        params = {'source': 'supervisor', 'mission_id': mid}
        with self.assertRaisesRegex(ValueError, 'Finish or cancel'):
            send('memory.forget', **params)
        with patch.object(supervisor, 'structured_reply', side_effect=[{'tasks':['summary']},
                {'summary':'Sensitive abstract.', 'evidence':'Sensitive attachment.'}]):
            completed = send('resume', mission_id=mid)
        self.assertEqual(completed['status'], 'completed')
        timeline = send('timeline', mission_id=mid)
        with closing(terminal.open_history()) as db, db:
            db.execute("INSERT INTO missions VALUES(?,200,'Sensitive terminal','completed','Sensitive detail')", (mid,))
            db.execute("INSERT INTO subtasks VALUES(?,0,'disk',?)", (mid, json.dumps({'secret':'temporary'})))
            db.execute("INSERT INTO workspace_fixes(mission,project,filename,report,replacement) VALUES(?,?,?,?,?)",
                       (mid,'/tmp/test','one.py','{}','Sensitive code'))
        with owner_socket(self.root), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(mission_rpc.cli(['memory-forget', 'supervisor', str(mid)]), 0)
        first = json.loads(out.getvalue())
        self.assertEqual(send('memory.forget', **params), first)
        keep, = send('memory.search', query='Sensitive')['matches']
        self.assertEqual(keep['source'], 'agent_terminal')
        with self.assertRaisesRegex(ValueError,'unavailable'):
            send('memory.search', query='Sensitive', scope='task', mission_id=mid)
        current = send('get', mission_id=mid)
        for field in ('status','capabilities','deadline','external_data_allowed','external_budget_tinybar'):
            self.assertEqual(current[field],completed[field])
        self.assertEqual(current['goal'], '')
        self.assertIsNone(current['agents'][0]['result'])
        self.assertEqual(send('timeline', mission_id=mid), timeline)
        with closing(terminal.open_history(read_only=True)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM supervisor_search WHERE rowid=?', (mid,)).fetchone()[0],0)
            self.assertEqual(db.execute('SELECT count(*) FROM workspace_fixes WHERE mission=?', (mid,)).fetchone()[0],0)
        send('memory.forget', source='agent_terminal', mission_id=mid)
        with closing(terminal.open_history(read_only=True)) as db:
            self.assertEqual(db.execute('SELECT request,detail FROM missions WHERE id=?',(mid,)).fetchone(),('',''))
            self.assertEqual(db.execute('SELECT reading FROM subtasks WHERE mission_id=?',(mid,)).fetchone(),(None,))
        self.assertFalse(send('memory.search', query='Sensitive')['matches'])
        self.assertGreater(send('create', goal='A new checkpoint')['mission_id'], mid)

    def test_forget_rejects_bad_inputs_and_is_atomic_in_an_old_partial_index(self):
        for params in ({}, {'source':'other','mission_id':1}, {'source':'supervisor','mission_id':True},
                       {'source':'supervisor','mission_id':1,'scope':'owner'}, {'source':'supervisor','mission_id':1}):
            with self.assertRaises(ValueError):
                send('memory.forget', **params)
        self.assertEqual(list(self.root.iterdir()), [])
        mid = send('create', goal='Do not lose this')['mission_id']
        send('cancel', mission_id=mid)
        with closing(terminal.open_history()) as db, db:
            db.execute('DROP TABLE memory_task_scopes')
            db.execute('DROP TABLE workspace_fixes')
            db.execute("CREATE TRIGGER stop_forget BEFORE UPDATE OF goal ON supervisor_goals "
                       "BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END")
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'fixture rollback'):
            send('memory.forget', source='supervisor', mission_id=mid)
        with closing(terminal.open_history(existing=True)) as db, db:
            self.assertEqual(db.execute('SELECT goal FROM supervisor_search WHERE rowid=?',(mid,)).fetchone(),
                             ('Do not lose this',))
            db.execute('DROP TRIGGER stop_forget')
            db.execute('DROP TABLE supervisor_search')
        self.assertEqual(send('memory.forget', source='supervisor', mission_id=mid)['status'], 'forgotten')
        self.assertEqual(send('memory.search',query='lose')['matches'], [])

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
