"""Exercise the first Mainnet extraction gates entirely with disposable fixtures."""
import base64
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import select
import subprocess
import time
import unittest

import delivery
import quote_http
import test_checkout_http as checkout_fixture
from test_buyer_gateway import GATEWAY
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

VERIFY_FIXTURE = '''
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createHostedVerifyOnly } from './packages/payments/hosted-facilitator.ts';
import { checkoutConfig } from './runtime/checkout-http.ts';
import { inspectExtractionReadiness, openReadinessDatabase } from './runtime/extraction-readiness.ts';
import { fixtureReadinessDependencies } from './runtime/extraction-readiness-fixture.ts';
import { recordExtractionVerifyEvidence } from './runtime/extraction-verify-preflight.ts';
const { orderId, signature, publicKey, database, output, port, gateFile, observations } = JSON.parse(readFileSync(0,'utf8'));
const verify = createHostedVerifyOnly('blocky402', async account => account === '0.0.91' ?
  createPublicKey({ format: 'jwk', key: publicKey }) : null, async request => {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, 'https://api.blocky402.com/verify');
    const response = await fetch(`http://127.0.0.1:${port}/verify`, { method: 'POST', redirect: 'error', signal: request.signal,
      headers: { 'content-type': 'application/json' }, body: await request.text() });
    return new Response(response.body, { status: response.status, headers: response.headers });
  });
const db = openReadinessDatabase(database);
try {
  const config = checkoutConfig(process.env);
  const status = await recordExtractionVerifyEvidence(db, orderId, config,
    'blocky402', signature, output, verify, 'fixture');
  const readiness = status === 'evidence_saved' ? await inspectExtractionReadiness(db, orderId, config,
    'blocky402', gateFile, { ...fixtureReadinessDependencies(observations, 'blocky402'), fixture: false,
      providerCheck: async () => { throw new Error('fixture evidence reached the live reporter'); } }) : null;
  console.log(JSON.stringify({ scope: 'fixture', status, live_provider_gate: readiness?.gates.provider }));
} finally { db.close(); }
'''

VERIFY_EVIDENCE_BINDING_FIXTURE = '''
import { readFileSync } from 'node:fs';
import { providerReadiness } from './packages/payments/provider-readiness.ts';
import { checkoutConfig } from './runtime/checkout-http.ts';
import { inspectExtractionReadiness, openReadinessDatabase } from './runtime/extraction-readiness.ts';
import { fixtureReadinessDependencies } from './runtime/extraction-readiness-fixture.ts';
import { recordExtractionVerifyEvidence } from './runtime/extraction-verify-preflight.ts';
const input = JSON.parse(readFileSync(0, 'utf8'));
const checkout = checkoutConfig(process.env);
const db = openReadinessDatabase(input.database);
try {
  if (input.envelope) {
    // The test envelope has no transaction or signature bytes. Verification is injected.
    const status = await recordExtractionVerifyEvidence(db, input.orderId, checkout, 'blocky402',
      input.envelope, input.output, async () => ({isValid: true, payer: '0.0.91'}), 'hosted_verify_only');
    console.log(JSON.stringify({status}));
  } else {
    let calls = 0;
    const { read } = fixtureReadinessDependencies(input.observations, 'blocky402');
    const report = await inspectExtractionReadiness(db, input.orderId, checkout, 'blocky402',
      input.gateFile, { read, forCheckout: true, transportConfigured: true, providerCheck: async options => {
        calls++;
        return providerReadiness({...options, read: async () => Response.json({
          kinds: [{ scheme: 'exact', x402Version: 2, network: 'hedera:mainnet', extra: { feePayer: checkout.feePayer } }],
          signers: { 'hedera:*': [checkout.feePayer] },
        })});
      } });
    console.log(JSON.stringify({report, calls}));
  }
} finally { db.close(); }
'''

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
        self.evidence = directory / 'synthetic-evidence.json'
        self.gate = {'version': 1, 'allowNewCheckout': True, 'approvedOrderId': self.order_id,
                     'reviewedRevision': 'a' * 40, 'releaseRevisionFile': str(self.marker),
                     'catalogSha256': hashlib.sha256(catalog.read_bytes()).hexdigest(),
                     'verifyEvidenceFile': str(self.evidence)}
        self.observations = {'catalogFile': str(catalog), 'health': {'service': 'nograos-web', 'status': 'ok'},
                             'providerState': 'verified'}
        self.evidence.write_text(json.dumps({
            'scope': 'fixture', 'provider': 'blocky402', 'basis': 'hosted_verify_response',
            'observedAtUnixS': int(time.time()), 'source': 'synthetic-readiness-test',
            'terms': {'orderId': self.order_id, 'amount': self.quote['amount_atomic'],
                      'network': self.quote['network'], 'asset': self.quote['asset'], 'recipient': '0.0.10',
                      'feePayer': '0.0.20', 'ceiling': self.order['max_amount_atomic'],
                      'expiresAtUnixS': self.quote['deadline_unix_s'], 'resultPath': self.result_path},
            'response': {'isValid': True, 'payer': '0.0.91'},
        }), encoding='utf-8')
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

    @contextmanager
    def buyer_gateway(self, checkout):
        ledger = self.file.with_name('buyer.sqlite3')
        with loopback_server(self.intake) as intake:
            args = ['node', '--input-type=module', '-e', GATEWAY, str(ledger), str(intake), str(checkout), 'challenge']
            with subprocess.Popen(args, cwd=ROOT, env=dict(self.env, NOGRA_INTAKE_TOKEN=self.operator),
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as gateway:
                try:
                    self.assertTrue(select.select([gateway.stdout], [], [], 5)[0])
                    yield int(gateway.stdout.readline())
                finally:
                    gateway.terminate()
                    stdout, stderr = gateway.communicate(timeout=5)
                    for private in (self.buyer, self.operator, self.order['documents'][0]['text']):
                        self.assertNotIn(private, stdout + stderr)

    def test_buyer_challenge_to_verify_evidence_with_settlement_closed(self):
        self.evidence.unlink()
        self.gate['allowNewCheckout'] = False
        self.write_inputs()
        settings = {'FIXTURE_READINESS_CONFIG': str(self.gate_file),
                    'FIXTURE_READINESS_OBSERVATIONS': str(self.observations_file)}
        buyer = [('Authorization', 'Bearer ' + self.buyer)]
        self.cli = ['node', 'runtime/checkout-http.ts', str(self.file), '0', '--challenge-only']
        order_bytes = json.dumps(self.order).encode()
        with self.listening(hosted=True) as preview, self.buyer_gateway(preview) as gateway:
            status, _, quote = self.send(gateway, '/api/quotes', headers=buyer + [
                ('Content-Type', 'application/json'), ('Content-Length', str(len(order_bytes))),
            ], body=order_bytes)
            self.assertEqual((status, json.loads(quote)['quote']), (200, self.quote))
            self.assertEqual(self.send(gateway, self.payment_path, headers=[('Authorization', 'Bearer ' + 'c' * 64)])[0], 404)
            status, headers, first = self.send(gateway, self.payment_path, headers=buyer)
            self.assertEqual((status, headers['nogra-checkout-mode']), (402, 'challenge-only'))
            expected = {'buyerAccount': '0.0.91', 'nodeAccountIds': ['0.0.3'], 'orderId': self.order_id,
                        'resourceUrl': checkout_fixture.ORIGIN + self.payment_path, 'payTo': '0.0.10',
                        'feePayer': '0.0.20', 'maxTinybar': self.order['max_amount_atomic']}
            proofs = json.loads(subprocess.check_output(
                ['node', 'packages/payments/fixtures/signed-retries.mjs'], cwd=ROOT, timeout=10,
                input=json.dumps({'challenge': headers['payment-required'], 'expected': expected}).encode()))
            signature = proofs['original']['signature']
            signed = [('Payment-Signature', signature)]
            self.assertEqual(self.send(gateway, self.payment_path, headers=buyer + signed)[0], 503)
            self.assertEqual(self.send(preview, self.payment_path, headers=signed)[0], 503)

        calls = []

        class Verify(BaseHTTPRequestHandler):
            def do_POST(self):
                calls.append(self.path)
                self.rfile.read(int(self.headers['content-length']))
                data = b'{"isValid":true,"payer":"0.0.91"}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *_):
                pass

        with loopback_server(Verify) as provider, self.listening(fixture=GATED_CHECKOUT, **settings) as checkout:
            self.assertEqual(self.send(checkout, self.payment_path)[0], 503)
            preflight_input = {'port': provider, 'database': str(self.file), 'output': str(self.evidence),
                               'orderId': self.order_id, 'signature': signature, 'publicKey': proofs['publicKey'],
                               'gateFile': str(self.gate_file), 'observations': str(self.observations_file)}
            env = dict(self.env, BLOCKY402_API_KEY='b402_' + '0' * 64)
            before = self.file.read_bytes()
            args = ['node', '--input-type=module', '-e', VERIFY_FIXTURE]
            observed = subprocess.check_output(args, cwd=ROOT, env=env, timeout=10,
                                               input=json.dumps(preflight_input).encode())
            self.assertEqual(json.loads(observed), {'scope': 'fixture', 'status': 'evidence_saved',
                                                   'live_provider_gate': 'verify_evidence_mismatch'})
            self.assertEqual(self.file.read_bytes(), before)
            self.assertEqual(self.evidence.stat().st_mode & 0o777, 0o600)
            archived = self.evidence.read_bytes()
            for private in (self.buyer, signature, env['BLOCKY402_API_KEY']):
                self.assertNotIn(private.encode(), archived + observed)
            evidence = json.loads(archived)
            self.assertEqual(evidence['terms']['amount'], self.quote['amount_atomic'])
            self.assertEqual(evidence['terms']['expiresAtUnixS'], self.quote['deadline_unix_s'])
            closed = self.inspect(1)
            self.assertEqual((closed['reason'], closed['gates']['provider']), ('checkout_closed', 'ready'))
            self.assertEqual(self.send(checkout, self.payment_path, headers=signed)[0], 503)
            repeated = subprocess.check_output(args, cwd=ROOT, env=env, timeout=10,
                                               input=json.dumps(preflight_input).encode())
            self.assertEqual(json.loads(repeated)['status'], 'evidence_output_unavailable')
            self.assertEqual(self.evidence.read_bytes(), archived)

            self.gate['allowNewCheckout'] = True  # Simulated owner approval; the buyer still uses challenge-only ingress.
            self.write_inputs()
            with self.db:
                self.db.execute('UPDATE context_checks SET fresh_until=0 WHERE order_id=?', (self.order_id,))
            self.measure(self.db, self.order_id)
            owner = hashlib.sha256(b'fixture-worker').digest()
            self.assertTrue(publish_capacity(self.db, owner, 'a' * 64, 'a' * 64, 240))
            with self.buyer_gateway(checkout) as gateway:
                status, _, retried = self.send(gateway, self.payment_path, headers=buyer)
                self.assertEqual((status, retried), (402, first))
                self.assertEqual(self.send(gateway, self.payment_path, headers=buyer + signed)[0], 503)
                for field, altered in [('orderId', 'other'), ('amount', '1'), ('recipient', '0.0.99'),
                                       ('network', 'hedera:testnet'), ('feePayer', '0.0.99'),
                                       ('expiresAtUnixS', evidence['terms']['expiresAtUnixS'] - 1)]:
                    with self.subTest(field=field):
                        self.evidence.write_text(json.dumps({**evidence, 'terms': {**evidence['terms'], field: altered}}),
                                                 encoding='utf-8')
                        self.assertEqual(self.inspect(1)['gates']['provider'], 'verify_evidence_mismatch')
                        status, _, reply = self.send(gateway, self.payment_path, headers=buyer)
                        self.assertEqual((status, json.loads(reply)['reason']), (503, 'verify_evidence_mismatch'))
            self.evidence.write_bytes(archived)
            # Move the admitted clock into the past without extending the saved deadline or terms.
            snapshot = json.loads(self.db.execute('SELECT snapshot_json FROM admissions WHERE order_id=?',
                                                  (self.order_id,)).fetchone()[0])
            snapshot['quote']['deadline_unix_s'] = int(time.time()) - 1
            snapshot['steps'][0]['at_unix_s'] = snapshot['quote']['deadline_unix_s'] - self.order['delivery_window_secs']
            with self.db:
                self.db.execute('UPDATE admissions SET snapshot_json=? WHERE order_id=?', (json.dumps(snapshot), self.order_id))
            self.assertEqual(self.inspect(1)['gates']['provider'], 'verify_evidence_mismatch')
            expired = subprocess.check_output(args, cwd=ROOT, env=env, timeout=10,
                                              input=json.dumps(preflight_input).encode())
            self.assertEqual(json.loads(expired)['status'], 'quote_expired')
            self.assertEqual(self.send(checkout, self.payment_path)[0], 503)
        self.assertEqual(calls, ['/verify'])
        self.assertEqual(self.db.execute('SELECT count(*) FROM payment_attempts').fetchone(), (0,))
        self.assertEqual(self.db.execute('SELECT count(*) FROM paid_deliveries').fetchone(), (0,))
        self.assertEqual(self.db.execute('SELECT count(*) FROM fixture_calls').fetchone(), (0,))
        print(json.dumps({'scope': 'fixture', 'unsigned_challenge': 402, 'verify_only_calls': 1,
                          'matched_challenge': 402, 'wrong_order_and_expiry': 503, 'settlements': 0}), flush=True)

    def test_live_report_requires_current_hosted_challenge_evidence(self):
        self.cli = ['node', 'runtime/checkout-http.ts', str(self.file), '0', '--challenge-only']
        with self.listening(hosted=True) as preview:
            status, headers, _ = self.send(preview, self.payment_path)
        self.assertEqual(status, 402)
        challenge = base64.b64decode(headers['payment-required'])
        stored, = self.db.execute('SELECT quote FROM payment_orders WHERE order_id=?', (self.order_id,)).fetchone()
        self.assertEqual(challenge, stored.encode())
        terms = json.loads(challenge)
        resource = terms['resource']['url']
        envelope = base64.b64encode(json.dumps({'x402Version': 2, 'resource': terms['resource'],
                                                 'accepted': terms['accepts'][0], 'payload': {}}).encode()).decode()
        args = ['node', '--input-type=module', '-e', VERIFY_EVIDENCE_BINDING_FIXTURE]
        inputs = {'database': str(self.file), 'orderId': self.order_id, 'output': str(self.evidence),
                  'observations': str(self.observations_file), 'gateFile': str(self.gate_file)}

        def run(**fields):
            before = self.file.read_bytes()
            observed = subprocess.check_output(args, cwd=ROOT, env=self.env, timeout=10,
                                               input=json.dumps({**inputs, **fields}).encode())
            self.assertEqual(self.file.read_bytes(), before)
            self.assertNotIn(envelope.encode(), observed)
            return json.loads(observed)

        self.evidence.unlink()
        self.assertEqual(run(envelope=envelope)['status'], 'evidence_saved')
        evidence = json.loads(self.evidence.read_bytes())
        self.assertEqual(self.evidence.stat().st_mode & 0o777, 0o600)
        self.assertEqual(evidence['scope'], 'hosted_verify_only')
        self.assertEqual(evidence['challengeSha256'], hashlib.sha256(challenge).hexdigest())
        self.assertEqual(evidence['resourceUrl'], resource)
        self.assertEqual(evidence['proofSha256'], hashlib.sha256(envelope.encode()).hexdigest())
        self.assertNotIn(envelope.encode(), self.evidence.read_bytes())

        accepted = run()
        self.assertEqual(accepted['calls'], 1)
        self.assertEqual((accepted['report']['scope'], accepted['report']['gates']['provider']),
                         ('live_read_only', 'ready'))
        for private in (resource, evidence['challengeSha256'], evidence['proofSha256']):
            self.assertNotIn(private, json.dumps(accepted['report']))
        for key, value in [('scope', None), ('scope', 'fixture'), ('challengeSha256', '0' * 64),
                           ('resourceUrl', checkout_fixture.ORIGIN + '/invalid'), ('proofSha256', None),
                           ('proofSha256', 'a' * 64 + '\n')]:
            with self.subTest(key=key, value=value):
                changed = dict(evidence)
                if value is None:
                    changed.pop(key)
                else:
                    changed[key] = value
                self.evidence.write_text(json.dumps(changed), encoding='utf-8')
                refused = run()
                self.assertEqual(refused['calls'], 0)
                self.assertEqual(refused['report']['gates']['provider'], 'verify_evidence_mismatch')

        self.evidence.write_text(json.dumps(evidence), encoding='utf-8')
        with self.db:
            self.db.execute('UPDATE payment_orders SET quote=? WHERE order_id=?',
                            (stored + '\n', self.order_id))
        staled = run()
        self.assertEqual(staled['calls'], 0)
        self.assertEqual(staled['report']['gates']['provider'], 'verify_evidence_mismatch')
        self.assertEqual(self.db.execute('SELECT count(*) FROM payment_attempts').fetchone(), (0,))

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
