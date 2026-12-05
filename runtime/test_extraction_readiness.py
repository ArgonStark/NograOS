"""Exercise the first Mainnet extraction gates entirely with disposable fixtures."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import unittest

import delivery
import quote_http
import test_checkout_http as checkout_fixture
from test_capacity import CapacityFixture, ROOT
from test_settled_dispatch import loopback_server
from worker_channel import handler_for, publish_capacity


GATED_CHECKOUT = checkout_fixture.FIXTURE.replace(
    'const server = createCheckoutServer(checkoutConfig(process.env), facilitator, db);', '''
import { inspectExtractionReadiness } from './runtime/extraction-readiness.ts';
import { fixtureReadinessDependencies } from './runtime/extraction-readiness-fixture.ts';
const config = checkoutConfig(process.env);
const fixture = process.env.FIXTURE_READINESS_OBSERVATIONS;
const gate = orderId => inspectExtractionReadiness(db, orderId, config, 'blocky402', process.env.FIXTURE_READINESS_CONFIG,
  { ...fixtureReadinessDependencies(fixture, 'blocky402'), forCheckout: true, transportConfigured: true });
const server = createCheckoutServer(config, facilitator, db, gate);
''')


class ExtractionReadinessTests(CapacityFixture):
    listening = checkout_fixture.CheckoutHttpTests.listening
    send = checkout_fixture.CheckoutHttpTests.send

    @classmethod
    def setUpClass(cls):
        artifacts = subprocess.check_output(['cargo', 'build', '--offline', '--locked', '-p', 'nogra-intake',
                                             '--message-format=json'], cwd=ROOT, timeout=60)
        cls.binary, = [Path(row['executable']) for row in map(json.loads, artifacts.splitlines()) if row.get('executable')]

    def setUp(self):
        super().setUp()
        self.buyer = 'b' * 64
        self.operator = 'SyntheticIntakeCredentialForReadiness'
        self.env = {'PATH': os.environ['PATH'], 'NOGRA_CHECKOUT_ORIGIN': checkout_fixture.ORIGIN,
                    'NOGRA_CHECKOUT_RECIPIENT': '0.0.10', 'NOGRA_CHECKOUT_FEE_PAYER': '0.0.20',
                    'NOGRA_WORKER_PROFILE_SHA256': 'a' * 64, 'BLOCKY402_API_KEY': 'fixture-secret-must-not-leak'}
        self.order = json.loads((ROOT / 'contracts/examples/order.json').read_text())
        self.order['delivery_window_secs'] = 180
        self.order_id = self.order['order_id']
        self.payment_path = f'/api/orders/{self.order_id}/payment'
        self.result_path = f'/api/orders/{self.order_id}/result'
        self.intake = quote_http.handler_for(self.file, self.binary, self.operator, buyer_results=True)
        order_bytes = json.dumps(self.order).encode()
        with loopback_server(self.intake) as port:
            status, _, first = self.send(port, '/api/quotes', headers=[
                ('Authorization', f'Bearer {self.operator}'), ('Nogra-Result-Token', self.buyer),
                ('Content-Type', 'application/json'), ('Content-Length', str(len(order_bytes))),
            ], body=order_bytes)
            self.assertEqual(status, 200)
            self.quote = json.loads(first)['quote']
        self.measure(self.db, self.order_id)
        self.db.executescript(delivery.SCHEMA)
        handler_for(self.file, 'offlineReadinessWorkerToken', capacity_window=240, capacity_profile='a' * 64)
        owner = hashlib.sha256(b'fixture-worker').digest()
        self.assertTrue(publish_capacity(self.db, owner, 'a' * 64, 'a' * 64, 240))

        directory = self.file.parent
        catalog = directory / 'services.json'
        catalog.write_bytes((ROOT / 'contracts/services.json').read_bytes())
        self.marker = directory / 'release-sha'
        self.marker.write_text('a' * 40, encoding='utf-8')
        self.gate_file = directory / 'gate.json'
        self.observations_file = directory / 'observations.json'
        evidence = directory / 'synthetic-evidence.json'
        evidence.write_text('{"fixture":"explicit synthetic verifier evidence"}', encoding='utf-8')
        self.gate = {'version': 1, 'allowNewCheckout': True, 'approvedOrderId': self.order_id,
                     'reviewedRevision': 'a' * 40, 'releaseRevisionFile': str(self.marker),
                     'catalogSha256': hashlib.sha256(catalog.read_bytes()).hexdigest(),
                     'verifyEvidenceFile': str(evidence)}
        self.observations = {'catalogFile': str(catalog), 'health': {'service': 'nograos-web', 'status': 'ok'},
                             'providerState': 'verified'}
        self.write_inputs()

    def write_inputs(self):
        self.gate_file.write_text(json.dumps(self.gate), encoding='utf-8')
        self.observations_file.write_text(json.dumps(self.observations), encoding='utf-8')

    def inspect(self, status, *, file=None, fixture=True):
        before = self.file.read_bytes()
        args = ['node', 'runtime/extraction-readiness-cli.ts', str(file or self.file), self.order_id,
                'blocky402', str(self.gate_file)]
        if fixture:
            args.extend(['--fixture', str(self.observations_file)])
        result = subprocess.run(args, cwd=ROOT, env=self.env, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        self.assertEqual(self.file.read_bytes(), before)
        for secret in (self.buyer, self.operator, self.env['BLOCKY402_API_KEY'], self.order['documents'][0]['text']):
            self.assertNotIn(secret.encode(), result.stdout + result.stderr)
        return json.loads(result.stdout)

    def test_read_only_probe_names_each_gate_and_never_opens_or_creates_an_order(self):
        ready = self.inspect(0)
        self.assertEqual((ready['scope'], ready['ready'], ready['reason']), ('fixture', True, 'ready'))
        self.assertEqual(self.db.execute('SELECT reserved_order FROM worker_capacity').fetchone(), (None,))
        self.assertIsNone(self.db.execute("SELECT 1 FROM sqlite_schema WHERE name='payment_attempts'").fetchone())
        for state, reason in [('absent', 'waiting_for_pr94'), ('mismatch', 'verifier_mismatch'),
                              ('timeout', 'verifier_timeout'), ('advertised', 'verify_evidence_mismatch')]:
            with self.subTest(state=state):
                self.observations['providerState'] = state
                self.write_inputs()
                self.assertEqual(self.inspect(1)['gates']['provider'], reason)
        evidence = self.gate.pop('verifyEvidenceFile')
        self.observations['providerState'] = 'verified'
        self.write_inputs()
        self.assertEqual(self.inspect(1)['gates']['provider'], 'waiting_for_verify_evidence')
        self.gate['verifyEvidenceFile'] = evidence
        self.gate['catalogSha256'] = '0' * 64
        self.observations['health']['status'] = 'offline'
        self.marker.write_text('b' * 40, encoding='utf-8')
        self.write_inputs()
        gates = self.inspect(1)['gates']
        self.assertEqual((gates['release'], gates['catalog'], gates['health']),
                         ('release_mismatch', 'catalog_mismatch', 'health_unready'))
        missing = self.file.with_name('missing.sqlite3')
        self.assertEqual(self.inspect(2, file=missing)['reason'], 'invalid_configuration_or_database')
        self.assertFalse(missing.exists())

    def test_blocks_challenge_then_preserves_same_paid_order_through_checkout_closure(self):
        settings = {'FIXTURE_READINESS_CONFIG': str(self.gate_file),
                    'FIXTURE_READINESS_OBSERVATIONS': str(self.observations_file)}
        with self.listening(fixture=GATED_CHECKOUT, **settings) as port:
            for state, reason in [('absent', 'waiting_for_pr94'), ('mismatch', 'verifier_mismatch'),
                                  ('timeout', 'verifier_timeout')]:
                self.observations['providerState'] = state
                self.write_inputs()
                status, headers, body = self.send(port, self.payment_path)
                self.assertEqual((status, json.loads(body)['reason']), (503, reason))
                self.assertNotIn('payment-required', headers)
            self.observations['providerState'] = 'verified'
            self.write_inputs()
            self.assertTrue(self.inspect(0)['ready'])
            with self.db:
                self.db.execute('UPDATE worker_offer_heartbeat SET fresh_until_s=unixepoch()-1')
            self.assertEqual(self.inspect(1)['gates']['worker'], 'worker_heartbeat_unavailable')
            status, headers, body = self.send(port, self.payment_path)
            self.assertEqual((status, json.loads(body)['reason']), (503, 'worker_heartbeat_unavailable'))
            self.assertNotIn('payment-required', headers)
            owner = hashlib.sha256(b'fixture-worker').digest()
            self.assertTrue(publish_capacity(self.db, owner, 'a' * 64, 'a' * 64, 240))
            status, headers, body = self.send(port, self.payment_path)
            self.assertEqual(status, 402)
            self.assertIn('payment-required', headers)
            challenge = json.loads(body)
            payload = {'x402Version': 2, 'resource': challenge['resource'], 'accepted': challenge['accepts'][0], 'payload': {}}
            signature = [('Payment-Signature', base64.b64encode(json.dumps(payload).encode()).decode())]
            status, _, first_receipt = self.send(port, self.payment_path, headers=signature)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(first_receipt)['amount_atomic'], self.quote['amount_atomic'])

        self.gate['allowNewCheckout'] = False
        self.observations['providerState'] = 'absent'
        self.write_inputs()
        with self.db:
            self.db.execute('DELETE FROM worker_offer_heartbeat')
        closed = self.inspect(1)
        self.assertEqual((closed['reason'], closed['recovery']['payment']), ('checkout_closed', 'settled'))
        self.cli = ['node', 'runtime/checkout-http.ts', str(self.file), '0', '--hosted-blocky402',
                    '--readiness', str(self.gate_file)]
        with self.listening(hosted=True) as port:
            status, headers, body = self.send(port, self.payment_path)
            self.assertEqual((status, json.loads(body)['reason']), (503, 'checkout_closed'))
            self.assertNotIn('payment-required', headers)
            status, _, receipt = self.send(port, self.payment_path, headers=signature)
            self.assertEqual((status, receipt), (200, first_receipt))
        result = json.loads((ROOT / 'contracts/examples/result.json').read_text())
        outputs = [{key: row[key] for key in ('answer', 'evidence')} for row in result['rows']]
        checkout_fixture.CheckoutHttpTests.exercise_worker_claim(self, self.order, '0.0.10', self.binary, outputs)
        with loopback_server(self.intake) as port:
            for buyer, expected in ((self.buyer, 200), ('c' * 64, 404)):
                status, _, body = self.send(port, self.result_path, method='GET', headers=[('Authorization', 'Bearer ' + buyer)])
                self.assertEqual(status, expected)
                if expected == 200:
                    self.assertEqual(json.loads(body), result)
        self.assertEqual(self.inspect(1)['recovery'], {'payment': 'settled', 'delivery': 'delivered'})
        self.assertEqual(self.db.execute('SELECT operation FROM fixture_calls ORDER BY rowid').fetchall(),
                         [('verify',), ('settle',)])
        for table in ('payment_attempts', 'paid_deliveries', 'deliveries'):
            self.assertEqual(self.db.execute(f'SELECT order_id FROM {table}').fetchall(), [(self.order_id,)])
        print(json.dumps({'scope': 'fixture', 'ready_challenge': 402, 'stopped_worker': 503,
                          'matched_receipt_replayed': True, 'settlements': 1, 'private_delivery': 'delivered'}), flush=True)


if __name__ == '__main__':
    unittest.main()
