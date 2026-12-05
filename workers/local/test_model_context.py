import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import capacity
import context_fit
import extract
import mission_governor
import model_context
import mission_rpc
from test_tool_registry import owner_socket


class SelectionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.weights = root / 'fixture.gguf'
        self.weights.write_bytes(b'local test weights')
        self.slot = {'n_ctx': 4096, 'is_processing': False}
        props = {'build_info': context_fit.PINNED_BUILD, 'model_alias': 'nogra-local', 'total_slots': 1,
                 'model_path': str(self.weights), 'chat_template': 'fixture',
                 'default_generation_settings': {'params': {'reasoning_format': 'none'}}}
        self.responses = {'/props': props, '/slots': [self.slot], '/v1/models': {'data': [{'id': 'nogra-local'}]}}
        self.calls = []
        test = self

        class Model(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                test.calls.append(self.path)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(test.responses[self.path]).encode())

        server = ThreadingHTTPServer(('127.0.0.1', 0), Model)
        self.port = server.server_port
        server_thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02})
        server_thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server_thread.join)
        self.addCleanup(server.shutdown)
        self.use_patch(capacity, 'MODEL_BYTES', self.weights.stat().st_size)
        self.use_patch(context_fit, 'PINNED_TEMPLATE_SHA256', context_fit.sha256(b'fixture'))
        self.memory = {'slots': 1, 'reason': 'measured_profile_fits'}
        self.use_patch(capacity, 'measure', lambda: self.memory)
        self.benchmark = root / 'benchmark.json'
        measured = json.loads(model_context.BENCHMARK.read_text())
        measured['gguf_sha256'] = hashlib.sha256(self.weights.read_bytes()).hexdigest()
        measured['result']['profile_sha256'] = context_fit.profile(self.port, 'nogra-local')
        self.benchmark.write_text(json.dumps(measured))
        self.use_patch(model_context, 'BENCHMARK', self.benchmark)
        self.calls.clear()

    def use_patch(self, obj, key, value):
        patcher = patch.object(obj, key, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def select(self, context='auto', prompt=3840, output=256):
        return model_context.select_context(self.weights, self.port, context, prompt, output)

    def test_owner_socket_reports_ready_and_offline_without_sending_inputs(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp, patch.dict(os.environ, {
                'XDG_RUNTIME_DIR': tmp, 'XDG_STATE_HOME': tmp, 'NOGRA_AGENT_GGUF': str(self.weights),
                'NOGRA_AGENT_MODEL': 'nogra-local', 'NOGRA_AGENT_MODEL_PORT': str(self.port)}), owner_socket(Path(tmp)):
            self.memory['host_available_bytes'] = 1234567
            ready = mission_rpc.call('model.status', output_tokens=128)
            self.assertEqual((ready['status'], ready['ready_slots'], ready['context_tokens'],
                              ready['reserved_output_tokens'], ready['max_prompt_tokens']), ('ready', 1, 4096, 128, 3968))
            self.assertEqual(ready['memory'], {'host_available_bytes': 1234567})
            self.assertNotIn(str(self.weights), json.dumps(ready))
            self.assertEqual(set(self.calls), {'/props', '/slots', '/v1/models'})
            original = self.weights.read_bytes()
            self.weights.write_bytes(b'x' * len(original))
            changed = mission_rpc.call('model.status')
            self.assertEqual((changed['status'], changed['reason'], changed['context_tokens']),
                             ('unavailable', 'weights_mismatch', None))
            self.weights.write_bytes(original)
            self.calls.clear()
            for params in ({'url': 'https://example.invalid'}, {'goal': 'PRIVATE'}, {'output_tokens': 257},
                           {'output_tokens': 0}, {'output_tokens': True}):
                with self.subTest(params=params), self.assertRaises(ValueError):
                    mission_rpc.call('model.status', **params)
            self.assertFalse(self.calls)
            with socket.socket() as offline:
                offline.bind(('127.0.0.1', 0))
                with patch.dict(os.environ, {'NOGRA_AGENT_MODEL_PORT': str(offline.getsockname()[1])}):
                    result = mission_rpc.call('model.status')
            self.assertEqual((result['status'], result['context_tokens'], result['max_prompt_tokens'],
                              result['ready_slots']), ('unavailable', None, None, None))
            self.assertEqual(result['reserved_output_tokens'], 256)
            self.assertFalse((Path(tmp) / 'nograos').exists())

    def test_auto_and_explicit_budget(self):
        for context, output in [('auto', 256), ('4096', 96)]:
            tokens = 4096 - output
            report = self.select(context, tokens, output)
            self.assertEqual(report['decision'], 'selected')
            self.assertEqual(report['selected_context_tokens'], 4096)
            self.assertEqual(report['max_prompt_tokens'], tokens)
            self.assertEqual(report['mode'], 'auto' if context == 'auto' else 'manual')
            self.assertNotIn(str(self.weights), json.dumps(report))
            self.assertEqual(self.select(context, tokens + 1, output)['reason'], 'token_budget_exceeds_context')

    def test_untested_sizes_and_invalid_reserve(self):
        for value in (16384, 32768, 65536, 131072):
            report = self.select(str(value))
            self.assertEqual((report['reason'], report['selected_context_tokens']), ('context_not_benchmarked', None))
        for value in (0, 257, True):
            with self.assertRaises(ValueError):
                self.select(output=value)
        self.assertEqual(self.calls, [])

    def test_changed_weights_path_and_benchmark(self):
        self.weights.write_bytes(b'x' * self.weights.stat().st_size)
        self.assertEqual(self.select()['reason'], 'weights_mismatch')
        self.responses['/props']['model_path'] = '/somewhere/private.gguf'
        report = self.select()
        self.assertEqual(report['reason'], 'server_weights_path_mismatch')
        self.assertNotIn('private.gguf', json.dumps(report))
        self.responses['/props']['model_path'] = str(self.weights)
        self.weights.write_bytes(b'local test weights')
        saved = json.loads(self.benchmark.read_text())
        saved['result']['profile_sha256'] = '0' * 64
        self.benchmark.write_text(json.dumps(saved))
        self.assertEqual(self.select()['reason'], 'unbenchmarked_profile')

    def test_low_memory_busy_reserved_and_wrong_size(self):
        self.memory.update(slots=0, reason='insufficient_cgroup_memory')
        self.assertEqual(self.select()['reason'], 'insufficient_cgroup_memory')
        self.memory['slots'] = 1
        with extract.model_slot(self.port):
            self.assertEqual(self.select()['reason'], 'slot_reserved')
        self.slot['is_processing'] = True
        self.assertEqual(self.select()['reason'], 'slot_profile_mismatch')
        self.slot.update(n_ctx=16384, is_processing=False)
        self.assertEqual(self.select()['reason'], 'context_not_benchmarked')

    def test_auto_selects_the_active_measured_context_and_explains_the_tight_profile(self):
        first = self.select(prompt=4500)
        self.assertEqual(first['reason'], 'token_budget_exceeds_context')
        self.assertEqual(self.select('8192')['reason'], 'active_context_mismatch')
        self.slot['n_ctx'] = 8192
        measured = json.loads(model_context.BENCHMARK_8K.read_text())
        measured['gguf_sha256'] = hashlib.sha256(self.weights.read_bytes()).hexdigest()
        measured['result']['profile_sha256'] = context_fit.profile(self.port, 'nogra-local', context_tokens=8192)
        path = self.benchmark.with_name('benchmark-8192.json')
        path.write_text(json.dumps(measured))
        with patch.object(model_context, 'BENCHMARK_8K', path), patch.object(capacity, 'measure', return_value=self.memory) as memory:
            automatic = self.select(prompt=4500)
            memory.assert_called_once_with(context_tokens=8192, peak_rss_bytes=measured['peak_rss_bytes'])
            explicit = self.select('8192', prompt=4500)
            self.memory.update(slots=0, reason='insufficient_cgroup_memory')
            self.assertEqual(self.select(prompt=4500)['reason'], 'insufficient_cgroup_memory')
        for report in (automatic, explicit):
            self.assertEqual((report['decision'], report['selected_context_tokens']), ('selected', 8192))
            self.assertEqual(report['candidate_rejections'], [
                {'context_tokens': 4096, 'reason': 'token_budget_exceeds_context'},
            ])
            self.assertEqual(report['near_context_prompt_tokens'], 7893)

    def test_governor_reads_the_memory_floor_for_the_active_profile(self):
        self.slot['n_ctx'] = 8192
        for preference in ("auto", "8192"):
            with self.subTest(preference=preference), patch.dict(os.environ, {
                'NOGRA_AGENT_GGUF': str(self.weights), 'NOGRA_AGENT_MODEL_PORT': str(self.port),
                'NOGRA_AGENT_CONTEXT': preference,
            }), patch.object(mission_governor.platform, 'system', return_value='Linux'), \
                    patch.object(model_context, 'profile_memory', return_value={'reason': 'insufficient_cgroup_memory'}) as memory:
                self.assertEqual(mission_governor.wait_reason(), 'insufficient_cgroup_memory')
                memory.assert_called_once_with(8192, proc=Path('/proc'), mount=Path(capacity.CGROUP_MOUNT))

    def test_cli_offline_endpoint_is_unavailable(self):
        with socket.socket() as offline:
            offline.bind(('127.0.0.1', 0))
            result = subprocess.run([sys.executable, model_context.__file__, '--gguf', str(self.weights),
                                     '--port', str(offline.getsockname()[1])], capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 1)
        report = json.loads(result.stdout)
        self.assertIsNone(report['selected_context_tokens'])
        self.assertEqual(report['reason'], 'model_or_weights_unavailable')
        self.assertNotIn(str(self.weights), result.stdout.decode())
