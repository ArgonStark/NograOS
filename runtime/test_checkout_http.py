"""Real loopback HTTP and reserved SQLite checkout, with a test-only facilitator."""
import base64
from contextlib import contextmanager, closing
import http.client
import json
import os
import select
import subprocess

from test_capacity import CapacityFixture, ROOT

HOST = 'checkout.example'
ORIGIN = 'https://' + HOST
PATH = '/api/orders/a/payment'
FIXTURE = '''
import {checkoutConfig, createCheckoutServer, openCheckoutDatabase} from './runtime/checkout-http.ts';
const [file, outcome] = process.argv.slice(1);
const db = openCheckoutDatabase(file);
db.exec('CREATE TABLE IF NOT EXISTS fixture_calls(operation TEXT)');
const record = db.prepare('INSERT INTO fixture_calls VALUES (?)');
const transaction = '0.0.20@1700000000.000000001';
const facilitator = {
  async verify(_payment, terms) {
    record.run('verify');
    return { signedOrderId: terms.extra.orderId, transactionId: transaction };
  },
  async settle() {
    record.run('settle');
    if (outcome === 'pending') throw new Error('test settlement unconfirmed');
    return { success: true, network: 'hedera:mainnet', transaction };
  },
};
const server = createCheckoutServer(checkoutConfig(process.env), facilitator, db);
server.listen(0, '127.0.0.1', () => console.log('127.0.0.1:' + server.address().port));
process.once('SIGTERM', () => server.close(() => db.close()));
'''


class CheckoutHttpTests(CapacityFixture):
    def setUp(self):
        super().setUp()
        self.env = {'PATH': os.environ['PATH'], 'NOGRA_CHECKOUT_ORIGIN': ORIGIN,
                    'NOGRA_CHECKOUT_RECIPIENT': '0.0.10', 'NOGRA_CHECKOUT_FEE_PAYER': '0.0.20',
                    'NOGRA_WORKER_PROFILE_SHA256': 'a' * 64}
        self.cli = ['node', 'runtime/checkout-http.ts', str(self.file), '0', '--hosted-blocky402']

    @contextmanager
    def listening(self, mode='settled', *, hosted=False, **settings):
        command = self.cli if hosted else ['node', '--input-type=module', '-e', FIXTURE, str(self.file), mode]
        with subprocess.Popen(command, cwd=ROOT, env=dict(self.env, **settings), text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                self.assertTrue(select.select([proc.stdout], [], [], 10)[0], 'listener did not start')
                address = proc.stdout.readline().strip()
                if not address:
                    self.fail('Listener exited before startup: ' + proc.stderr.read())
                self.assertRegex(address, r'^(?:Checkout listening on )?127\.0\.0\.1:[1-9]\d*$')
                yield int(address.rsplit(':', 1)[1])
            finally:
                proc.terminate()
                try:
                    proc.wait(5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    raise

    def send(self, port, path=PATH, *, method='POST', host=HOST, headers=(), body=None):
        with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            if host is not None:
                conn.putheader('Host', host)
            for k, v in headers:
                conn.putheader(k, v)
            conn.endheaders(body)
            response = conn.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()

    def test_startup_validates_opt_in_credentials_and_existing_database(self):
        fake = 'b402_' + '0' * 64
        missing = str(self.file.with_name('missing.sqlite3'))
        for args, changes in [(self.cli[:-1], {}), (self.cli, {'BLOCKY402_API_KEY': ''}),
                              (self.cli, {'BLOCKY402_API_KEY': 'malformed'}),
                              (self.cli, {'NOGRA_CHECKOUT_ORIGIN': 'https://checkout.example/path'}),
                              (self.cli, {'NOGRA_CHECKOUT_ORIGIN': 'http://checkout.example'}),
                              (self.cli, {'NOGRA_CHECKOUT_RECIPIENT': 'alias'}),
                              (self.cli, {'NOGRA_CHECKOUT_FEE_PAYER': ''}),
                              (self.cli, {'NOGRA_WORKER_PROFILE_SHA256': ''}),
                              ([*self.cli[:2], missing, *self.cli[3:]], {})]:
            with self.subTest(args=args, settings=list(changes)):
                env = dict(self.env, BLOCKY402_API_KEY=fake)
                env.update(changes)
                result = subprocess.run(args, cwd=ROOT, env=env, capture_output=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(result.stdout)
                self.assertNotIn(fake.encode(), result.stderr)
        self.assertFalse(os.path.exists(missing))
        with self.listening(hosted=True, BLOCKY402_API_KEY=fake) as port:
            self.assertEqual(self.send(port, '/api/orders/missing/payment')[0], 404)

    def test_ambiguous_headers_body_or_route_cannot_reserve(self):
        self.offer()
        with self.listening() as port:
            for args, status in [({'host': '127.0.0.1'}, 400), ({'host': None}, 400),
                                 ({'headers': [('Host', HOST)]}, 400),
                                 ({'headers': [('PAYMENT-SIGNATURE', 'YQ=='), ('Payment-Signature', 'YQ==')]}, 400),
                                 ({'headers': [('Payment-Signature', '')]}, 400),
                                 ({'headers': [('Payment-Signature', 'YQ==,YQ==')]}, 400),
                                 ({'headers': [('Content-Length', '1')], 'body': b'x'}, 413),
                                 ({'headers': [('Transfer-Encoding', 'chunked')], 'body': b'0\r\n\r\n'}, 413),
                                 ({'headers': [('Expect', '100-continue')]}, 417),
                                 ({'method': 'GET'}, 405), ({'path': PATH + '?url=test'}, 404),
                                 ({'path': ORIGIN + PATH}, 404), ({'path': PATH.replace('/a/', '/%61/')}, 404)]:
                with self.subTest(args=args):
                    reply = self.send(port, **args)
                    self.assertEqual(reply[0], status)
                    self.assertNotIn('location', reply[1])
            self.assertEqual(self.send(port, headers=[('Payment-Signature', 'a' * 65537)])[0], 400)
            self.assertEqual(self.db.execute('SELECT reserved_order FROM worker_capacity').fetchone(), (None,))
            self.assertEqual(self.db.execute('SELECT count(*) FROM fixture_calls').fetchone(), (0,))

    def test_unavailable_database(self):
        with self.listening() as port:
            with self.db:
                self.db.execute('DROP TABLE admissions')
            status, headers, body = self.send(port)
            self.assertEqual((status, json.loads(body)), (503, {'error': 'payment_unavailable'}))
            self.assertNotIn('payment-required', headers)
            self.assertEqual(self.db.execute('SELECT count(*) FROM fixture_calls').fetchone(), (0,))

    def exercise_replay(self, mode, wanted_status):
        self.offer()
        with self.listening(mode) as port:
            status, headers, body = self.send(port, headers=[('Forwarded', 'host=other.example;proto=http'),
                                                             ('X-Forwarded-Host', 'other.example')])
            self.assertEqual(status, 402)
            self.assertEqual(headers['cache-control'], 'no-store')
            self.assertEqual(base64.b64decode(headers['payment-required']), body)
            quote = json.loads(body)
            self.assertEqual(quote['resource']['url'], ORIGIN + PATH)
            self.assertEqual(quote['accepts'][0]['amount'], '1234')
            self.assertEqual(self.send(port, '/api/orders/b/payment')[0], 409)
            payment = {'x402Version': 2, 'resource': quote['resource'], 'accepted': quote['accepts'][0], 'payload': {}}
            signature = base64.b64encode(json.dumps(payment).encode()).decode()
            signed = [('Payment-Signature', signature)]
            status, first_headers, first_body = self.send(port, headers=signed)
            self.assertEqual(status, wanted_status)
            self.assertEqual(json.loads(first_body)['order_id'], 'a')
            self.assertEqual('payment-response' in first_headers, status == 200)
        with self.db:
            self.db.execute('UPDATE context_checks SET fresh_until=0')
        with self.listening(mode, NOGRA_CHECKOUT_RECIPIENT='0.0.11', NOGRA_CHECKOUT_FEE_PAYER='0.0.21') as port:
            status, replay_headers, replay_body = self.send(port, headers=signed)
            self.assertEqual((status, replay_body), (wanted_status, first_body))
            self.assertEqual(replay_headers.get('payment-response'), first_headers.get('payment-response'))
            self.assertEqual(self.send(port, headers=[('Payment-Signature', base64.b64encode(b'changed').decode())])[0], 409)
            self.assertEqual(self.db.execute('SELECT operation FROM fixture_calls ORDER BY rowid').fetchall(),
                             [('verify',), ('settle',)])

    def test_settled_replay(self):
        self.exercise_replay('settled', 200)

    def test_pending_replay(self):
        self.exercise_replay('pending', 202)
