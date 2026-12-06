"""Exercise native local execution and unsigned v2 quote retries with synthetic inputs."""
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import os
import shutil
import subprocess
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch

import economic_mission as mission
import marketplace


PROFILE = 'a' * 64
REPO = Path(__file__).resolve().parents[2]
APP = REPO / 'apps/mission-control/native-dist'


def fail(*_args, **_kwargs):
    raise AssertionError('Unexpected effect.')


def local(order, *flags):
    if flags == ('--measure-only',):
        return {'profile_sha256': PROFILE, 'prompt_tokens': 9}
    if flags != ('--expected-profile', PROFILE, '--expected-prompt-tokens', '9'):
        fail()
    text = 'پاسخ محلی'
    request = {key: order[key] for key in ('model', 'prompt', 'max_output_tokens')}
    return {'service_id': 'text-inference', 'model': 'nogra-local', 'profile_sha256': PROFILE, 'model_id': 'fixture-model',
            'request_sha256': mission.digest(mission.canonical(request)), 'output_sha256': mission.digest(text.encode()),
            'text': text, 'elapsed_ms': 9, 'finish_reason': 'stop',
            'usage': {'prompt_tokens': 9, 'completion_tokens': 3, 'total_tokens': 12}}


def unavailable(*_args):
    raise ValueError('Synthetic local unavailability.')


def quote(order, expires=60):
    return {'status': 'quoted', 'quote': {'order_id': 'buyer-one', 'amount_atomic': '15000',
            'max_amount_atomic': order['max_amount_atomic'], 'deadline_unix_s': expires},
            'inference_capacity': {'state': 'available', 'valid_until_unix_s': expires - 20}}


class EconomicMissionTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_decision_pins_local_profile_and_replays_committed_output(self):
        first = mission.run(self.root, fail, goal='Say hello', worker=local, allow_quote=True)
        self.assertEqual((first['status'], first['route'], first['result']['profile_sha256']), ('completed', 'local', PROFILE))
        result = mission.summary(first)
        self.assertIn('9 input / 3 output tokens', result)
        self.assertIn('پاسخ محلی', result)
        self.assertIn('Local compute cost is unmeasured', result)
        self.assertNotIn('Say hello', result)
        self.assertEqual(mission.run(self.root, fail, mid=first['id'], worker=fail, allow_quote=True), first)
        self.assertEqual(mission.latest(self.root), first['id'])
        self.assertEqual((self.root / first['id'] / 'mission.json').stat().st_mode & 0o777, 0o600)

    def test_budget_and_local_measurement_fail_without_sending_any_data(self):
        with self.assertRaisesRegex(ValueError, 'UTF-8'):
            mission.run(self.root, fail, goal='x' * 8193, worker=fail, allow_quote=True)
        self.assertFalse(list(self.root.iterdir()))
        def too_large(_order, *flags):
            self.assertEqual(flags, ('--measure-only',))
            return {'profile_sha256': PROFILE, 'prompt_tokens': 4095}

        blocked = mission.run(self.root, fail, goal='Stay on device', worker=too_large)
        self.assertEqual(blocked['status'], 'local_unavailable')
        self.assertFalse((self.root / blocked['id'] / 'order.json').exists())
        oversized = mission.run(self.root, fail, goal='é' * 65, worker=unavailable, allow_quote=True)
        self.assertEqual(oversized['status'], 'local_unavailable')
        self.assertIn('128 bytes', mission.summary(oversized))

    def test_egress_consent_only_for_current_call_and_expiry_stops_same_order(self):
        seen = []

        def price(folder):
            order = mission.read_private(folder / 'order.json')
            seen.append((folder, order))
            self.assertEqual((order['version'], order['service_id'], order['model']), (2, 'text-inference', 'nogra-local'))
            self.assertNotIn('documents', order)
            return quote(order)

        cached = mission.run(self.root, price, goal='Private fixture prompt', worker=unavailable, allow_quote=True, clock=lambda: 10)
        self.assertEqual(cached['status'], 'quoted')
        self.assertIn('capacity unavailable', mission.summary(cached, now=40))
        self.assertEqual(mission.run(self.root, fail, mid=cached['id'], worker=fail, clock=lambda: 15), cached)
        reviewed = mission.quote_preview(self.root, cached['id'])
        with self.assertRaisesRegex(ValueError, 'changed after approval'):
            mission.run(self.root, fail, mid=cached['id'], worker=fail, allow_quote=True,
                        approved_request={**reviewed, 'prompt': 'Different'}, clock=lambda: 20)
        refreshed = mission.run(self.root, price, mid=cached['id'], worker=fail, allow_quote=True,
                                approved_request=reviewed, clock=lambda: 20)
        self.assertEqual(refreshed['result'], cached['result'])
        self.assertEqual(seen, [seen[0], seen[0]])
        interrupted = mission.run(self.root, lambda _: {'status': 'unavailable'}, mid=cached['id'], worker=fail,
                                  allow_quote=True, clock=lambda: 30)
        self.assertEqual(interrupted['result'], cached['result'])
        self.assertIn('capacity unavailable', mission.summary(interrupted, now=30))
        expired = mission.run(self.root, fail, mid=cached['id'], worker=fail, allow_quote=True, clock=lambda: 60)
        self.assertEqual((expired['status'], expired['result']), ('quote_expired', cached['result']))

    def test_mismatched_local_output_or_quote_body_is_rejected(self):
        def wrong(order, *flags):
            result = local(order, *flags)
            if flags != ('--measure-only',):
                result['output_sha256'] = 'b' * 64
            return result

        failed = mission.run(self.root, fail, goal='Do not accept wrong output', worker=wrong, allow_quote=True)
        self.assertEqual((failed['status'], failed['result']), ('local_unavailable', None))
        first = mission.run(self.root, lambda folder: quote(mission.read_private(folder / 'order.json')),
                            goal='Stay bound', worker=unavailable, allow_quote=True, clock=lambda: 10)
        order_path = self.root / first['id'] / 'order.json'
        mission.save(order_path, {**first['request'], 'prompt': 'Changed'})
        with self.assertRaisesRegex(ValueError, 'no longer matches'):
            mission.run(self.root, fail, mid=first['id'], worker=fail, allow_quote=True, clock=lambda: 20)

    def test_simultaneous_retry_cannot_execute_the_same_mission(self):
        blocked = mission.run(self.root, fail, goal='Existing mission', worker=unavailable)
        mid = blocked['id']
        with mission.mission_lock(self.root / mid):
            with self.assertRaisesRegex(ValueError, 'already running'):
                mission.run(self.root, fail, mid=mid, worker=fail)


@contextmanager
def gateway():
    observed = []
    expiration = int(time.time()) + 60

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            observed.append((self.path, body, self.headers['Authorization'], self.headers['Payment-Signature']))
            if self.path != '/api/quotes' or body.get('version') != 2 or self.headers['Payment-Signature']:
                self.send_error(400)
                return
            data = json.dumps({'order_id': body['order_id'], 'version': 2, 'service_id': body['service_id'],
                               'model': body['model'], 'max_output_tokens': body['max_output_tokens'],
                               'quote': {'amount_atomic': '15000', 'deadline_unix_s': expiration,
                                         'network': body['network'], 'asset': body['asset']},
                               'status': 'quoted', 'guard': {'decision': 'approved'},
                               'inference_capacity': {'state': 'available', 'valid_until_unix_s': expiration - 45}}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with listener(Handler) as server:
        yield f'http://127.0.0.1:{server.server_port}', observed


@contextmanager
def listener(handler):
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


class WorkerProcessTests(unittest.TestCase):
    def test_existing_worker_measures_and_generates_against_the_same_loopback_profile(self):
        calls = []
        template = 'Synthetic economic mission template'

        class Model(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def send_json(self, value):
                data = json.dumps(value).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self.send_json({'/v1/models': {'data': [{'id': 'nogra-local'}]},
                                '/slots': [{'n_ctx': 4096, 'is_processing': False}],
                                '/props': {'model_alias': 'nogra-local', 'total_slots': 1,
                                           'build_info': 'b12969-74e7f4465', 'chat_template': template,
                                           'default_generation_settings': {'params': {'reasoning_format': 'none'}}}}[self.path])

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                calls.append((self.path, payload))
                self.send_json({'/apply-template': {'prompt': 'fixture rendered prompt'},
                                '/tokenize': {'tokens': [4, 5, 6, 7]},
                                '/v1/chat/completions': {'model': 'nogra-local', 'choices': [
                                    {'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': 'Fixture output'}}],
                                    'usage': {'prompt_tokens': 4, 'completion_tokens': 2, 'total_tokens': 6}}}[self.path])

        pin = hashlib.sha256(template.encode()).hexdigest()
        bootstrap = ('from pathlib import Path; import runpy, sys; script=sys.argv[1]; '
                     'sys.path.insert(0,str(Path(script).parent)); import context_fit; '
                     f'context_fit.PINNED_TEMPLATE_SHA256={pin!r}; '
                     'sys.argv=sys.argv[1:]; runpy.run_path(script,run_name="__main__")')
        run = subprocess.run

        def fixture_worker(args, **kwargs):
            self.assertEqual(Path(args[2]).name, 'text_inference.py')
            self.assertNotIn('private operation', ' '.join(args))
            return run([*args[:2], '-c', bootstrap, *args[2:]], **kwargs)

        with tempfile.TemporaryDirectory() as work, listener(Model) as server, patch.dict(
                os.environ, {'NOGRA_AGENT_MODEL_PORT': str(server.server_port)}), patch.object(
                mission, 'LIB', REPO / 'workers/local'), patch.object(mission.subprocess, 'run', side_effect=fixture_worker):
            state = mission.run(Path(work), fail, goal='Synthetic private operation', limit=4, allow_quote=True)
            self.assertEqual(state['result']['text'], 'Fixture output')
            self.assertEqual(state['result']['usage']['prompt_tokens'], 4)
            self.assertRegex(state['result']['profile_sha256'], mission.HEX256)
        self.assertEqual([path for path, _ in calls], ['/apply-template', '/tokenize', '/apply-template', '/tokenize',
                                                       '/v1/chat/completions'])
        self.assertEqual(calls[-1][1]['max_tokens'], 4)


@unittest.skipUnless(shutil.which('node') and (APP / 'market-buyer.mjs').is_file(), 'build the native buyer bundle')
class BundledBuyerTests(unittest.TestCase):
    def test_real_unsigned_v2_buyer_keeps_order_and_bearer_across_retries(self):
        with tempfile.TemporaryDirectory() as folder, gateway() as (origin, seen), patch.object(marketplace, 'LIB', APP):
            root = Path(folder)
            def inquire(job):
                return marketplace.inquire(job, origin=origin)

            first = mission.run(root, inquire, goal='Synthetic local quote', worker=unavailable, allow_quote=True)
            self.assertEqual(first['status'], 'quoted')
            self.assertEqual(first['result']['capacity'], 'available')
            replay = mission.run(root, fail, mid=first['id'], worker=fail)
            self.assertEqual(replay, first)
            second = mission.run(root, inquire, mid=first['id'], worker=fail, allow_quote=True)
            self.assertEqual(first['result']['order_id'], second['result']['order_id'])
            self.assertEqual(len(seen), 2)
            self.assertEqual(seen[0], seen[1])
            self.assertEqual(seen[0][:2], ('/api/quotes', {**first['request'], 'order_id': first['result']['order_id']}))
            self.assertIsNone(seen[0][3])
            self.assertNotIn(seen[0][2], mission.summary(second))
            self.assertEqual((root / first['id'] / 'session.json').stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
