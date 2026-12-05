"""Exercise the buyer gateway with real loopback Rust intake and an offline checkout."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, ExitStack
import base64
import json
import os
from pathlib import Path
import secrets
import select
import sqlite3
import subprocess
import sys

import delivery
import quote_http
import test_checkout_http as checkout_fixture
from test_capacity import CapacityFixture, ROOT
from test_settled_dispatch import loopback_server


GATEWAY = '''
import { buyerGateway, buyerLedger } from './runtime/buyer-gateway.mjs';
const [file, intakePort, checkoutPort, mode, inferenceIntakePort] = process.argv.slice(1);
const ledger = buyerLedger(file, 2);
const server = buyerGateway({ledger, host: 'checkout.example', token: process.env.NOGRA_INTAKE_TOKEN,
    intakePort: Number(intakePort), checkoutPort: Number(checkoutPort), checkout: mode,
    inferenceIntakePort: inferenceIntakePort === undefined ? undefined : Number(inferenceIntakePort)});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
'''


class BuyerGatewayTests(CapacityFixture):
    listening = checkout_fixture.CheckoutHttpTests.listening
    send = checkout_fixture.CheckoutHttpTests.send

    @classmethod
    def setUpClass(cls):
        artifacts = subprocess.check_output(['cargo', 'build', '--offline', '--locked', '-p', 'nogra-intake',
                                             '--message-format=json'], cwd=ROOT)
        cls.binary, = [Path(v['executable']) for v in map(json.loads, artifacts.splitlines()) if v.get('executable')]

    def setUp(self):
        super().setUp()
        self.token = secrets.token_hex(32)
        self.key = secrets.token_hex(32)
        self.env = {'PATH': os.environ['PATH'], 'NOGRA_CHECKOUT_ORIGIN': checkout_fixture.ORIGIN,
                    'NOGRA_CHECKOUT_RECIPIENT': '0.0.10', 'NOGRA_CHECKOUT_FEE_PAYER': '0.0.20',
                    'NOGRA_WORKER_PROFILE_SHA256': 'a' * 64}
        self.order = json.loads((ROOT / 'contracts/examples/order.json').read_text())
        self.order['order_id'] = 'buyer-demo'
        self.ledger = self.file.with_name('buyer.sqlite3')

    @contextmanager
    def gateway(self, mode='challenge', *, inference_db=None, checkout_settings=None):
        intake = quote_http.handler_for(self.file, self.binary, self.token, buyer_results=True,
                                        request_context_check=True, min_order_tinybar='7000')
        with ExitStack() as stack:
            origin = stack.enter_context(loopback_server(intake))
            checkout = stack.enter_context(self.listening(**(checkout_settings or {})))
            command = ['node', '--input-type=module', '-e', GATEWAY, str(self.ledger), str(origin),
                       str(checkout), mode]
            if inference_db is not None:
                typed = quote_http.handler_for(inference_db, self.binary, self.token, buyer_results=True,
                                               text_inference=True)
                command.append(str(stack.enter_context(loopback_server(typed))))
            with subprocess.Popen(command, cwd=ROOT, env=dict(self.env, NOGRA_INTAKE_TOKEN=self.token),
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as proc:
                try:
                    self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
                    yield int(proc.stdout.readline())
                finally:
                    proc.terminate()
                    stdout, stderr = proc.communicate(timeout=5)
                    for secret in [self.key, self.token, self.order['documents'][0]['text']]:
                        self.assertNotIn(secret, stdout + stderr)

    def buyer(self, port, path, *, key=None, order=None, method='POST', extra=()):
        headers = [('Authorization', 'Bearer ' + (key or self.key)), *extra]
        body = None
        if order:
            body = json.dumps(order).encode()
            headers.extend([('Content-Length', str(len(body))), ('Content-Type', 'application/json')])
        return self.send(port, path, method=method, headers=headers, body=body)

    def test_quote_replay_checkout_challenge_and_private_delivery_across_restart(self):
        payment = '/api/orders/buyer-demo/payment'
        result = '/api/orders/buyer-demo/result'
        with self.gateway() as port:
            status, headers, body = self.buyer(port, '/api/quotes', order=self.order)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)['quote']['amount_atomic'], '7000')
            self.assertEqual(headers['link'], f'<{result}>; rel="result"')
            self.assertNotIn(self.key.encode(), body)
            self.assertNotIn(self.order['documents'][0]['text'].encode(), body)
            self.assertEqual(self.buyer(port, '/api/quotes', order=self.order)[2], body)
            self.measure(self.db, self.order['order_id'])
            self.offer()
            self.assertEqual(self.buyer(port, result, method='GET')[0], 404)
            self.assertEqual(self.buyer(port, payment, key=secrets.token_hex(32))[0], 404)
            status, headers, challenge = self.buyer(port, payment)
            self.assertEqual(status, 402)
            self.assertEqual(headers['nogra-checkout-mode'], 'challenge-only')
            self.assertEqual(json.loads(base64.b64decode(headers['payment-required'])), json.loads(challenge))
            self.assertEqual(json.loads(challenge)['resource']['url'], checkout_fixture.ORIGIN + payment)
            self.assertEqual(self.buyer(port, payment, extra=[('Payment-Signature', 'YQ==')])[0], 503)
            self.assertEqual(self.db.execute('SELECT COUNT(*) FROM fixture_calls').fetchone()[0], 0)
        # The worker-produced result and settlement below are local fixtures, never a mainnet sale.
        delivered = {'order_id': self.order['order_id'], 'rows': [{'id': 'notice', 'answer': '09:00',
                     'evidence': self.order['documents'][0]['text']}, {'id': 'poster', 'answer': None, 'evidence': None}]}
        with self.db:
            self.db.executescript(delivery.SCHEMA)
            tx = '0.0.20@1700000000.000000001'
            order_id = self.order['order_id']
            self.db.execute("INSERT INTO payment_attempts VALUES(?,?,?,'settled')", (order_id, 'fixture', tx))
            raw, = self.db.execute("SELECT snapshot_json FROM admissions WHERE order_id=?", (order_id,)).fetchone()
            receipt = delivery.settled_receipt(self.db, order_id, json.loads(raw)['quote'], '0.0.10')
            self.db.execute("INSERT INTO deliveries(order_id,state,queued_s,result_json) VALUES(?,'delivered',1,?)",
                            (order_id, json.dumps(delivered)))
            self.db.execute('INSERT INTO paid_deliveries VALUES(?,?,?)', (order_id, tx, json.dumps(receipt)))
        with self.gateway() as port:
            self.assertEqual(json.loads(self.buyer(port, result, method='GET')[2]), delivered)
            self.assertEqual(self.buyer(port, result, key=secrets.token_hex(32), method='GET')[0], 404)
            with self.db:
                self.db.execute('DELETE FROM result_readers WHERE order_id=?', (self.order['order_id'],))
            self.assertEqual(self.buyer(port, payment)[0], 404)
            self.assertEqual(self.buyer(port, result, method='GET')[0], 404)
        raw = self.ledger.read_bytes()
        for value in (self.key, self.token, self.order['documents'][0]['text']):
            self.assertNotIn(value.encode(), raw)

    def test_invalid_orders_release_slots_and_concurrent_valid_replay_keeps_binding(self):
        def submit(port, order, client):
            return self.buyer(port, '/api/quotes', order=order, extra=[('X-Nogra-Peer', client)])[0]

        with self.gateway() as port:
            bad = dict(self.order, documents=[])
            for i in range(3):
                self.assertEqual(submit(port, dict(bad, order_id=f'typo-{i}'), '127.0.0.2'), 400)
            with ThreadPoolExecutor(max_workers=2) as pool:
                invalid = pool.submit(submit, port, bad, '127.0.0.3')
                valid = pool.submit(submit, port, self.order, '127.0.0.4')
                self.assertEqual(invalid.result(), 400)
                self.assertEqual(valid.result(), 200)
            self.assertEqual(submit(port, self.order, '127.0.0.3'), 200)
            self.assertEqual(self.buyer(port, '/api/quotes', key=secrets.token_hex(32),
                            order=dict(self.order, order_id='second'))[0], 200)
        with self.gateway() as port:
            self.assertEqual(submit(port, self.order, '127.0.0.3'), 200)
            self.assertEqual(submit(port, dict(self.order, order_id='over-capacity'), '127.0.0.3'), 503)

    def test_limits_method_conflict_and_default_closed_checkout(self):
        with self.gateway('disabled') as port:
            self.assertEqual(self.buyer(port, '/api/quotes', method='GET')[0], 405)
            self.assertEqual(self.buyer(port, '/api/worker/claim')[0], 404)
            self.assertEqual(self.buyer(port, '/api/json-orders')[0], 404)
            self.assertEqual(self.buyer(port, '/api/json-offer', method='GET')[0], 404)
            self.assertEqual(self.buyer(port, '/api/orders/json-demo-001/result', method='GET')[0], 404)
            self.assertEqual(self.buyer(port, '/api/orders/a/snapshot', method='GET')[0], 404)
            self.assertEqual(self.buyer(port, '/api/quotes', key=self.token, order=self.order)[0], 401)
            self.assertEqual(self.buyer(port, '/api/quotes', extra=[('Content-Length', '262145')])[0], 413)
            self.assertEqual(self.buyer(port, '/api/quotes', order=self.order)[0], 200)
            self.assertEqual(self.buyer(port, '/api/quotes', key=secrets.token_hex(32), order=self.order)[0], 409)
            self.assertEqual(self.buyer(port, '/api/quotes', key=secrets.token_hex(32), order=dict(self.order, order_id='two'))[0], 200)
            self.assertEqual(self.buyer(port, '/api/quotes', order=self.order)[0], 429)
            self.assertEqual(self.buyer(port, '/api/orders/buyer-demo/payment')[0], 503)
        with self.gateway() as port:
            self.assertEqual(self.buyer(port, '/api/quotes', order=dict(self.order, order_id='three'))[0], 503)
            self.assertEqual(self.buyer(port, '/api/quotes', order=self.order)[0], 200)

    def test_split_intake_quotes_v2_in_its_own_rust_database_and_replays_after_restart(self):
        database = self.file.with_name('inference.sqlite3')
        order = json.loads((ROOT / 'contracts/examples/text-inference-quote.json').read_text())
        order_id = order['order_id']
        typed_key = secrets.token_hex(32)
        payment = f'/api/orders/{order_id}/payment'
        with self.gateway() as port:
            self.assertEqual(self.buyer(port, '/api/quotes', key=typed_key, order=order)[0], 400)
            self.assertEqual(self.buyer(port, '/api/quotes', order=self.order)[0], 200)
        with self.gateway(inference_db=database) as port:
            status, _, first = self.buyer(port, '/api/quotes', key=typed_key, order=order)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(first)['inference_capacity'], {'state': 'unavailable'})
            self.assertEqual(self.buyer(port, payment, key=typed_key)[0], 503)
            self.assertEqual(self.buyer(port, payment, key=typed_key, extra=[('Payment-Signature', 'YQ==')])[0], 503)
        with self.gateway(inference_db=database) as port:
            self.assertEqual(self.buyer(port, '/api/quotes', key=typed_key, order=order)[2], first)
        order_ids = {row[0] for row in self.db.execute('SELECT order_id FROM admissions')}
        self.assertIn(self.order['order_id'], order_ids)
        self.assertNotIn(order_id, order_ids)
        with closing(sqlite3.connect(database.resolve().as_uri() + '?mode=ro', uri=True)) as db:
            self.assertEqual(db.execute('SELECT order_id FROM admissions').fetchall(), [(order_id,)])

    def test_paid_extraction_survives_lost_checkout_response_on_dual_gateway(self):
        order = json.loads((ROOT / 'contracts/examples/order.json').read_text())
        order['delivery_window_secs'] = 180
        order_id = order['order_id']
        payment = f'/api/orders/{order_id}/payment'
        result = f'/api/orders/{order_id}/result'
        database = self.file.with_name('inference.sqlite3')
        typed = json.loads((ROOT / 'contracts/examples/text-inference-quote.json').read_text())
        typed_key = secrets.token_hex(32)
        with self.gateway('enabled', inference_db=database) as port:
            status, _, first = self.buyer(port, '/api/quotes', order=order)
            self.assertEqual(status, 200)
            self.assertEqual(self.buyer(port, '/api/quotes', key=typed_key, order=typed)[0], 200)
            self.measure(self.db, order_id)
            self.offer()
            status, headers, _ = self.buyer(port, payment)
            self.assertEqual(status, 402)
        extraction_preview = self.check_price_preview(self.file, order, '7000', 'accept')
        inference_preview = self.check_price_preview(database, typed, '5400', 'reprice')
        expected = {'buyerAccount': '0.0.91', 'nodeAccountIds': ['0.0.3'], 'orderId': order_id,
                    'resourceUrl': checkout_fixture.ORIGIN + payment, 'payTo': '0.0.10',
                    'feePayer': '0.0.20', 'maxTinybar': order['max_amount_atomic']}
        proofs = json.loads(subprocess.check_output(
            ['node', 'packages/payments/fixtures/signed-retries.mjs'], cwd=ROOT,
            input=json.dumps({'challenge': headers['payment-required'], 'expected': expected}).encode()))
        signed = [('Payment-Signature', proofs['original']['signature'])]
        settings = {'FIXTURE_BUYER_JWK': json.dumps(proofs['publicKey'])}
        disabled = f"/api/orders/{typed['order_id']}/payment"
        with self.gateway('enabled', inference_db=database,
                          checkout_settings=dict(settings, FIXTURE_WITHHOLD_SETTLED_RESPONSE='1')) as port:
            self.assertEqual(self.buyer(port, disabled, key=typed_key, extra=signed)[0], 503)
            with self.assertRaises(TimeoutError):
                self.buyer(port, payment, extra=signed)
        self.assertEqual(self.db.execute('SELECT status FROM payment_attempts WHERE order_id=?', (order_id,)).fetchone(),
                         ('settled',))

        expected_result = json.loads((ROOT / 'contracts/examples/result.json').read_text())
        outputs = [{key: row[key] for key in ('answer', 'evidence')} for row in expected_result['rows']]
        checkout_fixture.CheckoutHttpTests.exercise_worker_claim(self, order, expected['payTo'], self.binary, outputs)
        with self.gateway('enabled', inference_db=database, checkout_settings=settings) as port:
            self.assertEqual(self.buyer(port, '/api/quotes', order=order)[2], first)
            self.assertEqual(self.buyer(port, result, key=typed_key, method='GET')[0], 404)
            self.assertEqual(json.loads(self.buyer(port, result, method='GET')[2]), expected_result)
            status, _, body = self.buyer(port, payment, extra=signed)
            self.assertEqual(status, 200)
            receipt = json.loads(body)
            self.assertEqual(receipt['order_id'], order_id)
            self.assertEqual(receipt['transaction_id'], proofs['original']['transactionId'])
            self.assertEqual(receipt['amount_atomic'], json.loads(first)['quote']['amount_atomic'])
        self.assertEqual(self.db.execute('SELECT operation FROM fixture_calls ORDER BY rowid').fetchall(),
                         [('verify',), ('settle',)])
        for table in ('payment_attempts', 'paid_deliveries', 'deliveries'):
            self.assertEqual(self.db.execute(f'SELECT order_id FROM {table}').fetchall(), [(order_id,)], table)
        self.check_fixture_evidence(receipt, order)
        print(json.dumps({
            'evidence_scope': 'fixture', 'orders': {
                'v1': {'quote_atomic': receipt['amount_atomic'], 'decision': extraction_preview['pricing_guidance']['action'],
                       'buyer_timeout_recovered': True, 'mock_settlements': 1, 'private_deliveries': 1},
                'v2': {'quote_atomic': inference_preview['proposed_amount_atomic'],
                       'decision': inference_preview['pricing_guidance']['action'], 'checkout_status': 503},
            }, 'estimated_total_cost_atomic': '5500', 'minimum_price_atomic': '6471',
            'independent_sales': 0, 'realized_profit_atomic': None,
        }), flush=True)

    def check_price_preview(self, database, order, amount, action):
        original_db = database.read_bytes()
        order_id = order['order_id']
        packages = ROOT / 'packages/payments'
        exported = subprocess.check_output(
            ['node', packages / 'quote-economics-export.ts', database, order_id], cwd=ROOT, timeout=10)
        private = order.get('prompt') or order['documents'][0]['text']
        self.assertNotIn(private.encode(), exported)
        self.assertNotIn(self.key.encode(), exported)
        admission = database.with_name(f'{order_id}-economics.json')
        admission.write_bytes(exported)
        costs = packages / 'fixtures/contribution-quote-costs.json'
        preview = json.loads(subprocess.check_output(
            ['node', packages / 'contribution-quote-preview.ts', admission, costs], cwd=ROOT, timeout=10))
        self.assertEqual((preview['order_id'], preview['proposed_amount_atomic'], preview['max_amount_atomic']),
                         (order_id, amount, order['max_amount_atomic']))
        self.assertEqual(preview['estimated_total_cost_atomic'], '5500')
        self.assertEqual((preview['pricing_guidance']['action'], preview['pricing_guidance']['minimum_price_atomic']),
                         (action, '6471'))
        self.assertEqual(database.read_bytes(), original_db)
        return preview

    def check_fixture_evidence(self, receipt, order):
        evidence = self.file.with_name('fixture-sale-evidence.json')
        record = {
            'classification': 'fixture', 'classification_ref': 'loopback/checkout-timeout-delivery',
            'order_id': order['order_id'], 'transaction_id': receipt['transaction_id'],
        }
        # A duplicate attestation must still yield one matched receipt and zero independent sales.
        evidence.write_text(json.dumps({'version': 1, 'sales': [record, record]}), encoding='utf-8')
        before = self.file.read_bytes()
        command = [sys.executable, '-B', 'packages/payments/realized-revenue.py', self.file, '--evidence', evidence]
        result = subprocess.check_output(command, cwd=ROOT, timeout=10)
        self.assertNotIn(order['documents'][0]['text'].encode(), result)
        report = json.loads(result)
        row, = report['orders']
        self.assertEqual((row['order_id'], row['transaction_id'], row['gross_atomic'], row['classification']),
                         (order['order_id'], receipt['transaction_id'], receipt['amount_atomic'], 'fixture'))
        self.assertIsNone(row['realized_gross_atomic'])
        self.assertIsNone(row['net_profit_atomic'])
        market = json.loads(subprocess.check_output([*command, '--market-summary'], cwd=ROOT, timeout=10))
        self.assertEqual((market['status'], market['independent_sales']), ('unknown', 0))
        self.assertIsNone(market['operating_profit_atomic'])
        self.assertEqual(self.file.read_bytes(), before)
