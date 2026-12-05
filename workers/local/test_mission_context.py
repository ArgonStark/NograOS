from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socketserver
import tempfile
import threading
import unittest
from unittest.mock import patch

import context_fit

REAL_REQUEST = context_fit.request_json
import extract
import mission_rpc
import model_context
import supervisor
from test_tool_registry import owner_socket


def send(method, **params):
    return supervisor.dispatch({'version':1, 'method':method, **params})


class BudgetTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory(dir='/tmp')))
        self.weights = self.root/'fixture.gguf'
        self.weights.write_bytes(b'only a fixture')
        self.env = stack.enter_context(patch.dict(os.environ, {'XDG_STATE_HOME':str(self.root),
                                      'XDG_RUNTIME_DIR':str(self.root), 'NOGRA_AGENT_GGUF':str(self.weights),
                                      'NOGRA_AGENT_MODEL':'nogra-local', 'NOGRA_AGENT_MODEL_PORT':'56891'}))
        stack.enter_context(patch.object(model_context, 'measure_profile', return_value=({'result':{'model_id':'fixture'}}, 'a'*64, {'slots':1})))
        stack.enter_context(patch.object(model_context, 'check_server_path'))
        stack.enter_context(patch.object(context_fit, 'profile', return_value='a'*64))
        self.prompt_count = 3840
        self.fail = None
        self.requests = []
        self.after_template = None
        self.answer = {'tasks':['disk']}
        self.usage = None

        def endpoint(port, path, body=None, **options):
            self.requests.append((path, body))
            if self.fail == path:
                raise TimeoutError
            if path == '/apply-template':
                if self.after_template:
                    self.after_template()
                return {'prompt': json.dumps(body['messages'])}
            if path == '/tokenize':
                return {'tokens':[1]*self.prompt_count}
            self.assertEqual(path, '/v1/chat/completions')
            return {'model':'nogra-local','choices':[{'finish_reason':'stop', 'message':{
                    'role':'assistant','content':json.dumps(self.answer)}}],
                    'usage':{'prompt_tokens': self.prompt_count if self.usage is None else self.usage, 'completion_tokens':5,
                             'total_tokens':self.prompt_count+5}}
        stack.enter_context(patch.object(context_fit, 'request_json', side_effect=endpoint))

    def test_exact_boundary_and_schema_are_in_submitted_prompt(self):
        mid = send('create', goal='PRIVATE GOAL', allow_tools=['disk'])['mission_id']
        state = send('resume', mission_id=mid)
        self.assertEqual(state['status'], 'completed')
        stage, = send('mission.budget', mission_id=mid)['stages']
        self.assertEqual((stage['stage'],stage['prompt_tokens'],stage['reserved_output_tokens'],
                          stage['decision'],stage['reason']), ('mission_plan',3840,256,'fits','usage_verified'))
        self.assertEqual(stage['model_id'], 'fixture')
        templated, tokenized, generated = [payload for _, payload in self.requests]
        self.assertEqual(templated['messages'], generated['messages'])
        self.assertEqual(templated['chat_template_kwargs'], generated['chat_template_kwargs'])
        schema = generated['response_format']['json_schema']['schema']
        self.assertIn(json.dumps(schema, separators=(',', ':'), sort_keys=True), generated['messages'][0]['content'])
        self.assertEqual(json.loads(tokenized['content']), generated['messages'])
        self.assertEqual(generated['messages'][1]['content'], 'PRIVATE GOAL')
        self.assertNotIn('PRIVATE', json.dumps(stage))
        self.assertNotIn('PRIVATE', json.dumps(send('timeline', mission_id=mid)))

    def test_excess_timeout_usage_mismatch_and_retry(self):
        mid = send('create', goal='Inspect disk', allow_tools=['disk'])['mission_id']
        self.prompt_count = 3841
        self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
        first, = send('mission.budget', mission_id=mid)['stages']
        self.assertEqual((first['decision'],first['prompt_tokens']), ('exceeds',3841))
        self.assertNotIn('/v1/chat/completions', [p for p,_ in self.requests])
        self.prompt_count = 3840
        for path,reason in [('/tokenize','measurement_timeout'),('/v1/chat/completions','inference_timeout')]:
            self.fail = path
            self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
            row, = send('mission.budget', mission_id=mid)['stages']
            self.assertEqual(row['reason'], reason)
        self.fail = None
        self.usage = 3839
        self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
        self.assertEqual(send('mission.budget', mission_id=mid)['stages'][0]['reason'], 'unverified_model_usage')
        self.usage = None
        self.assertEqual(send('resume', mission_id=mid)['status'], 'completed')
        self.assertEqual(send('mission.budget', mission_id=mid)['stages'][0]['reason'], 'usage_verified')

    def test_structured_mission_uses_the_measured_eight_thousand_token_window(self):
        self.prompt_count = 4250
        mid = send('create', goal='Inspect disk.', allow_tools=['disk'])['mission_id']
        measured = {'result': {'model_id': 'fixture'}, 'inference_timeout_s': 140}
        with patch.object(model_context, 'measure_profile', return_value=(measured, 'a' * 64, {
                'slots': 1, 'context_tokens': 8192})):
            self.assertEqual(send('resume', mission_id=mid)['status'], 'completed')
        stage, = send('mission.budget', mission_id=mid)['stages']
        self.assertEqual((stage['context_tokens'], stage['prompt_tokens'], stage['decision']), (8192, 4250, 'fits'))
        self.assertIn('/v1/chat/completions', [path for path, _ in self.requests])

    def test_stalled_local_tokenizer_times_out_and_same_id_can_retry(self):
        release = threading.Event()

        class SilentTokenizer(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                release.wait(5)

        with ThreadingHTTPServer(('127.0.0.1', 0), SilentTokenizer) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                fake = context_fit.request_json.side_effect
                def endpoint(port, path, *args, **kwargs):
                    if path == '/tokenize':
                        return REAL_REQUEST(server.server_port, path, *args, timeout=.1)
                    return fake(port, path, *args, **kwargs)

                mid = send('create', goal='Inspect disk', allow_tools=['disk'])['mission_id']
                with patch.object(context_fit, 'request_json', side_effect=endpoint):
                    self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
                row, = send('mission.budget', mission_id=mid)['stages']
                self.assertEqual((row['reason'], row['prompt_tokens']), ('measurement_timeout', None))
                self.assertEqual(send('resume', mission_id=mid)['status'], 'completed')
            finally:
                release.set()
                server.shutdown()
                thread.join()

    def test_legacy_and_owner_cancellation(self):
        mid = send('create', goal='PRIVATE GOAL', allow_tools=['disk'])['mission_id']
        self.after_template = lambda: send('cancel', mission_id=mid)
        self.assertEqual(send('resume', mission_id=mid)['status'], 'cancelled')
        self.assertEqual([p for p,_ in self.requests], ['/apply-template'])
        with closing(supervisor.terminal.open_history()) as db, db:
            db.execute('DROP TABLE supervisor_budgets')
        self.assertEqual(send('mission.budget', mission_id=mid)['stages'], [])
        with patch.dict(os.environ, {'NOGRA_AGENT_GGUF':''}), patch.object(
                supervisor.terminal, 'model_json', return_value={'tasks':['disk']}):
            other = send('create', goal='old client', allow_tools=['disk'])['mission_id']
            self.assertEqual(send('resume', mission_id=other)['status'], 'completed')
            row, = send('mission.budget', mission_id=other)['stages']
            self.assertEqual((row['decision'],row['prompt_tokens']), ('unmeasured',None))

    def test_measured_memory_shortfall_records_its_reason_before_tokenization(self):
        mid = send('create', goal='Inspect disk', allow_tools=['disk'])['mission_id']
        memory = {'slots':0, 'reason':'insufficient_host_memory', 'allocatable_bytes':100, 'required_bytes':101}
        with patch.object(model_context, 'measure_profile', return_value=({'result':{'model_id':'fixture'}}, 'a'*64, memory)):
            self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
        row, = send('mission.budget', mission_id=mid)['stages']
        self.assertEqual((row['reason'], row['model_id'], row['allocatable_bytes'], row['required_bytes']),
                         ('insufficient_host_memory', 'fixture', 100, 101))
        self.assertIsNone(row['prompt_tokens'])
        self.assertEqual(self.requests, [])

    def test_missing_weights_occupied_slot_and_ownership(self):
        mid = send('create', goal='disk', allow_tools=['disk'])['mission_id']
        with extract.model_slot(56891):
            self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
            self.assertEqual(send('mission.budget', mission_id=mid)['stages'][0]['reason'], 'slot_reserved')
        self.weights.unlink()
        self.assertEqual(send('resume', mission_id=mid)['status'], 'failed')
        self.assertEqual(send('mission.budget', mission_id=mid)['stages'][0]['reason'], 'weights_missing')
        with patch.object(supervisor.terminal.os, 'getuid', return_value=os.getuid()+1), self.assertRaises(ValueError):
            send('mission.budget', mission_id=mid)
        for args in ({}, {'mission_id': True}, {'mission_id':mid, 'goal':'x'}):
            with self.assertRaises(ValueError):
                send('mission.budget', **args)


@unittest.skipUnless(os.environ.get('NOGRA_MISSION_CONTEXT_SMOKE') == '1', 'opt-in pinned loopback model')
class RealBudgetTests(unittest.TestCase):
    def test_single_source_busy_recovery_and_long_summary(self):
        with patch.object(socketserver, 'UnixStreamServer', socketserver.ThreadingUnixStreamServer), \
                tempfile.TemporaryDirectory(dir='/tmp') as tmp, patch.dict(os.environ, {
                'XDG_STATE_HOME':tmp,'XDG_RUNTIME_DIR':tmp}), owner_socket(Path(tmp)):
            call = mission_rpc.call
            port = int(os.environ.get('NOGRA_AGENT_MODEL_PORT','8080'))
            note = 'The greenhouse opens at noon.'
            mid = call('create', goal='Summarize the attached note with an exact supporting excerpt.',
                       document=note, allow_tools=['summary'])['mission_id']
            other = call('create', goal='Inspect the free space on the root disk.', allow_tools=['disk'])['mission_id']
            reached, release = threading.Event(), threading.Event()

            def hold_at_dispatch(port, path, *args, **kwargs):
                if path == '/v1/chat/completions' and not reached.is_set():
                    reached.set()
                    if not release.wait(10):
                        raise TimeoutError
                return REAL_REQUEST(port, path, *args, **kwargs)

            with patch.object(context_fit, 'request_json', side_effect=hold_at_dispatch) as observed, ThreadPoolExecutor(1) as pool:
                first = pool.submit(call, 'resume', mission_id=mid)
                try:
                    for _ in range(300):
                        if reached.wait(.1):
                            break
                        if first.done():
                            self.fail('Model unavailable before dispatch: ' + json.dumps(call('mission.budget', mission_id=mid)))
                    else:
                        self.fail('First request did not reach model dispatch within the measurement test deadline.')
                    self.assertEqual(call('resume', mission_id=other)['status'], 'failed')
                    self.assertEqual(call('mission.budget', mission_id=other)['stages'][0]['reason'], 'slot_reserved')
                finally:
                    release.set()
                state = first.result(timeout=90)
            self.assertEqual(call('resume', mission_id=other)['status'], 'completed')
            template = [args.args[2] for args in observed.call_args_list if args.args[1] == '/apply-template'][-1]
            self.assertEqual(state['status'], 'completed', state['error'])
            child, = state['agents']
            self.assertIn(child['result']['evidence'], note)
            small = call('mission.budget', mission_id=mid)
            self.assertEqual([s['reason'] for s in small['stages']], ['usage_verified','usage_verified'])
            self.assertTrue(all(s['context_tokens'] == 4096 for s in small['stages']))
            large = call('create', goal='Summarize the attached source.', document='a1'*4000,
                         allow_tools=['summary'])['mission_id']
            self.assertEqual(call('resume',mission_id=large)['status'], 'failed')
            row = call('mission.budget',mission_id=large)['stages'][-1]
            self.assertEqual(row['decision'], 'exceeds')
            self.assertGreater(row['prompt_tokens'] + row['reserved_output_tokens'], 4096)
            self.assertIsNone(row['completion_tokens'])
            # Calibrate fixture text on the real template and tokenizer, then exercise both sides via the RPC.
            def source_of_size(wanted):
                lo, hi = 0, 8000
                while lo <= hi:
                    n = (lo + hi) // 2
                    doc = note + '\n' + ('a1' * 4000)[:n]
                    messages = [template['messages'][0], {'role':'user','content':doc}]
                    _, tokens = context_fit.prompt_tokens(port, messages, chat_template_kwargs=template['chat_template_kwargs'])
                    if len(tokens) == wanted:
                        return doc
                    if len(tokens) < wanted:
                        lo = n + 1
                    else:
                        hi = n - 1
                self.fail('Could not construct an exact boundary on this tokenizer.')

            edges = []
            for target in (3841, 3840):
                with extract.model_slot(port, exclusive=True):
                    source = source_of_size(target)
                edge = call('create', goal='Summarize the attached source.', document=source,
                            allow_tools=['summary'])['mission_id']
                edge_state = call('resume', mission_id=edge)
                budget = call('mission.budget', mission_id=edge)['stages'][-1]
                self.assertEqual(budget['prompt_tokens'], target)
                if target == 3840:
                    self.assertEqual(budget['decision'], 'fits')
                    self.assertIn(budget['reason'], ('usage_verified', 'inference_timeout'))
                else:
                    self.assertEqual((budget['reason'], budget['completion_tokens']), ('prompt_plus_reserve_exceeds_context', None))
                edges.append((target, budget['reason'], edge_state['status']))
            print(json.dumps({'one_source': [(s['stage'],s['prompt_tokens'],s['completion_tokens']) for s in small['stages']],
                              'over_budget':row, 'after_busy':state['status'], 'edges':edges}))
