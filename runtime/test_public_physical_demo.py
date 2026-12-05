from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
from http.server import HTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest

from public_physical_demo import BUDGET, COOLDOWN, HEARTBEAT_TTL, JOB_TTL, PROTOCOL, Queue, Refusal, execute, handler, worker_once


WORKER = 'a' * 64
REVISION = 'b' * 40
ORIGIN = 'https://nograos.com'
REQUEST = {'scenario': 'compute-risk', 'offer': 'mesh'}


def measured_reply(_instructions, text, schema, stage, record):
    terms = json.loads(text)
    offer = terms['offer']
    assert set(terms) == {'offer', 'principal_tinybar', 'worker_price_tinybar', 'fee_cap_tinybar',
                          'budget_tinybar', 'trusted_destination'}
    assert stage == 'fixed_demo_review'
    assert 'additionalProperties' in schema
    record(stage, {'reason': 'usage_verified', 'prompt_tokens': 88, 'completion_tokens': 12})
    return {'review': {'mesh': 'budget_fit', 'premium': 'revise_budget', 'bargain': 'choose_trusted_worker'}[offer]}


class StateTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.now = 2000
        self.db = Path(self.directory.name) / 'demo.sqlite'
        self.queue = Queue(self.db, REVISION, WORKER, clock=lambda: self.now)

    def test_strict_scope_and_unavailable_worker(self):
        self.assertEqual(self.queue.status()['availability'], 'unavailable')
        with self.assertRaisesRegex(Refusal, 'unavailable'):
            self.queue.admit(REQUEST)
        for args in ({**REQUEST, 'goal': 'arbitrary text'}, {**REQUEST, 'offer': 'https://example.com'},
                     {**REQUEST, 'offer': []}, {'offer': 'mesh'}, {**REQUEST, 'scenario': None}):
            with self.assertRaisesRegex(Refusal, 'invalid_demo_intent'):
                self.queue.admit(args)
        with self.assertRaisesRegex(Refusal, 'worker_revision_mismatch'):
            self.queue.poll({'worker_revision': 'c' * 40})
        self.queue.poll({'worker_revision': REVISION})
        self.now += HEARTBEAT_TTL
        self.assertEqual(self.queue.status()['availability'], 'unavailable')

    def test_admission_is_global_atomic_durable_and_lease_does_not_repeat(self):
        self.queue.poll({'worker_revision': REVISION})

        def start(_):
            try:
                return self.queue.admit(REQUEST)
            except Refusal:
                return None

        with ThreadPoolExecutor(max_workers=8) as pool:
            accepted = [item for item in pool.map(start, range(16)) if item is not None]
        self.assertEqual(len(accepted), 1)
        job = accepted[0]
        lease = self.queue.poll({'worker_revision': REVISION})['job']['lease']
        self.assertIsNone(self.queue.poll({'worker_revision': REVISION})['job'])
        completion = {'id': job['id'], 'lease': lease, 'evidence': execute('mesh', measured_reply)}
        with self.assertRaisesRegex(Refusal, 'worker_lease_unavailable'):
            self.queue.complete({**completion, 'lease': 'f' * 64})
        self.queue.complete(completion)
        with self.assertRaisesRegex(Refusal, 'worker_lease_unavailable'):
            self.queue.complete(completion)
        with self.assertRaisesRegex(Refusal, 'result_unavailable'):
            self.queue.result(job['id'], WORKER)
        finished = self.queue.result(job['id'], job['read_token'])
        result = finished['result']
        self.assertEqual(finished['state'], 'complete')
        self.assertEqual(result['guard']['decision'], 'allow_preview')
        self.assertEqual(result['guard']['budget_tinybar'], str(BUDGET))
        self.assertEqual(result['model_review']['input_tokens'], 88)
        self.assertEqual(result['payment'], {'broadcast': False, 'signed': False, 'spend_tinybar': '0'})
        self.assertRegex(result['result_sha256'], r'^[0-9a-f]{64}$')
        restarted = Queue(self.db, REVISION, WORKER, clock=lambda: self.now)
        self.assertEqual(restarted.status()['availability'], 'cooldown')
        self.now += COOLDOWN
        restarted.poll({'worker_revision': REVISION})
        self.assertEqual(restarted.status()['availability'], 'ready')
        self.assertEqual(restarted.result(job['id'], job['read_token']), finished)

    def test_expired_running_job_is_not_replayed(self):
        self.queue.poll({'worker_revision': REVISION})
        job = self.queue.admit(REQUEST)
        lease = self.queue.poll({'worker_revision': REVISION})['job']['lease']
        self.now += JOB_TTL
        with self.assertRaisesRegex(Refusal, 'worker_lease_unavailable'):
            self.queue.complete({'id': job['id'], 'lease': lease, 'evidence': None})
        self.assertIsNone(self.queue.poll({'worker_revision': REVISION})['job'])
        self.assertEqual(self.queue.result(job['id'], job['read_token'])['state'], 'expired')

    def test_remote_evidence_cannot_override_the_guard(self):
        self.queue.poll({'worker_revision': REVISION})
        job = self.queue.admit({**REQUEST, 'offer': 'premium'})
        lease = self.queue.poll({'worker_revision': REVISION})['job']['lease']
        self.queue.complete({'id': job['id'], 'lease': lease, 'evidence': execute('mesh', measured_reply)})
        result = self.queue.result(job['id'], job['read_token'])['result']
        self.assertEqual(result['guard']['decision'], 'deny')
        self.assertEqual(result['guard']['reason'], 'budget_exceeded')
        self.assertFalse(result['agrees_with_guard'])

    def test_unmeasured_model_and_freeform_output_are_rejected(self):
        with self.assertRaisesRegex(ValueError, 'local_proof_unavailable'):
            execute('mesh', lambda *_: {'review': 'budget_fit'})

        def forged(a, b, c, d, record):
            measured_reply(a, b, c, d, record)
            return {'review': 'https://example.com'}

        with self.assertRaisesRegex(ValueError, 'local_proof_unavailable'):
            execute('mesh', forged)


class HTTPTests(unittest.TestCase):
    def test_fixed_workflow_http_round_trip(self):
        with TemporaryDirectory() as directory:
            queue = Queue(Path(directory) / 'demo.sqlite', REVISION, WORKER)
            with HTTPServer(('127.0.0.1', 0), handler(queue, ORIGIN)) as server:
                thread = Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    port = server.server_port

                    def request(method, url, body=None, headers=None):
                        with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=3)) as client:
                            client.request(method, url, json.dumps(body) if body is not None else None, headers or {})
                            response = client.getresponse()
                            return response.status, json.loads(response.read())

                    self.assertEqual(request('GET', '/api/demo/status'), (200, {'protocol': PROTOCOL,
                        'availability': 'unavailable', 'retry_after_s': 5}))
                    self.assertEqual(request('POST', '/internal/demo/poll', {'worker_revision': REVISION})[0], 404)
                    self.assertFalse(worker_once(port, WORKER, REVISION, measured_reply))
                    headers = {'Origin': ORIGIN, 'Content-Type': 'application/json'}
                    self.assertEqual(request('POST', '/api/demo/workflows', REQUEST, {'Origin': 'https://other.invalid'})[0], 403)
                    self.assertEqual(request('POST', '/api/demo/workflows', {**REQUEST, 'prompt': 'tool access'}, headers)[0], 400)
                    code, admitted = request('POST', '/api/demo/workflows', {**REQUEST, 'offer': 'bargain'}, headers)
                    self.assertEqual(code, 202)
                    self.assertEqual(request('POST', '/api/demo/workflows', REQUEST, headers)[0], 429)
                    url = '/api/demo/workflows/' + admitted['id']
                    self.assertEqual(request('GET', url)[0], 404)
                    self.assertTrue(worker_once(port, WORKER, REVISION, measured_reply))
                    code, done = request('GET', url, headers={'Authorization': 'Bearer ' + admitted['read_token']})
                    self.assertEqual(code, 200)
                    self.assertEqual(done['result']['guard']['reason'], 'unapproved_data_destination')
                    self.assertEqual(done['result']['model_review']['review'], 'choose_trusted_worker')
                    self.assertTrue(done['result']['agrees_with_guard'])
                finally:
                    server.shutdown()
                    thread.join()


if __name__ == '__main__':
    unittest.main()
