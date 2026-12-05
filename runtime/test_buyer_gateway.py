"""Exercise the buyer gateway with real loopback Rust intake and an offline checkout."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, ExitStack
import base64
import json
import os
import secrets
import select
import sqlite3
import subprocess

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
        cls.binary, = [v['executable'] for v in map(json.loads, artifacts.splitlines()) if v.get('executable')]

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
    def gateway(self, mode='challenge', *, inference_db=None):
        intake = quote_http.handler_for(self.file, self.binary, self.token, buyer_results=True,
                                        request_context_check=True, min_order_tinybar='7000')
        with ExitStack() as stack:
            origin = stack.enter_context(loopback_server(intake))
            checkout = stack.enter_context(self.listening())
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
            self.db.execute("INSERT INTO deliveries(order_id,state,queued_s,result_json) VALUES(?,'delivered',1,?)",
                            (self.order['order_id'], json.dumps(delivered)))
            self.db.execute('INSERT INTO paid_deliveries VALUES(?,?,?)', (self.order['order_id'], 'fixture', '{}'))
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
