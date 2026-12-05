"""Real loopback HTTP and reserved SQLite checkout, with a test-only facilitator."""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import select
import secrets
import sqlite3
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

import quote_http
from delivery import dispatch, recover_settled
from serve import handler_for
from worker_channel import handler_for as worker_handler, post, work_once
from test_settled_dispatch import loopback_server

from test_capacity import CapacityFixture, ROOT

HOST = 'checkout.example'
ORIGIN = 'https://' + HOST
PATH = '/api/orders/a/payment'
FIXTURE_SERVER = '''const server = createCheckoutServer(checkoutConfig(process.env), process.env.FIXTURE_DISABLE_PROVIDER ? null : facilitator,
                                    db, undefined, false, readSettlement || undefined);'''
FIXTURE = r'''
import { createPublicKey } from 'node:crypto';
import { createSignedBodyVerifier } from './packages/payments/signed-body.ts';
import {checkoutConfig, createCheckoutServer, openCheckoutDatabase} from './runtime/checkout-http.ts';
const [file, outcome] = process.argv.slice(1);
const db = openCheckoutDatabase(file);
db.exec('CREATE TABLE IF NOT EXISTS fixture_calls(operation TEXT)');
const record = db.prepare('INSERT INTO fixture_calls VALUES (?)');
const buyerKey = process.env.FIXTURE_BUYER_JWK;
const verifyPort = process.env.FIXTURE_VERIFY_PORT;
const verifySigned = buyerKey && createSignedBodyVerifier(
  async id => id === '0.0.91' ? createPublicKey({ format: 'jwk', key: JSON.parse(buyerKey) }) : null,
  async body => {
    if (!verifyPort) return { isValid: true, payer: '0.0.91' };
    const response = await fetch('http://127.0.0.1:' + verifyPort + '/verify', {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json' },
    });
    return response.json();
  },
);
const transactions = new WeakMap();
const facilitator = {
  async verify(payment, terms) {
    record.run('verify');
    const proof = verifySigned ? await verifySigned(payment, terms)
      : { signedOrderId: terms.extra.orderId, transactionId: '0.0.20@1700000000.000000001', buyerAccount: '0.0.91' };
    if (proof) transactions.set(payment, proof.transactionId);
    return proof;
  },
  async settle(payment) {
    record.run('settle');
    if (outcome === 'pending') throw new Error('test settlement unconfirmed');
    return { success: true, network: 'hedera:mainnet', transaction: transactions.get(payment) };
  },
};
const mirrorMode = process.env.FIXTURE_MIRROR_MODE;
const readSettlement = mirrorMode && (async request => {
  const match = /\/transactions\/([^?]+)/.exec(request.url)?.[1];
  if (!match || request.method !== 'GET' || new URL(request.url).hostname !== 'mainnet-public.mirrornode.hedera.com') {
    throw Error('Expected canonical Mirror transaction request');
  }
  db.exec('CREATE TABLE IF NOT EXISTS fixture_mirror_reads(transaction_id TEXT)');
  db.prepare('INSERT INTO fixture_mirror_reads VALUES (?)').run(match);
  if (mirrorMode === 'unindexed') return new Response(null, {status: 404});
  const read = db.prepare(`
    SELECT p.quote,a.transaction_id FROM payment_orders p JOIN payment_attempts a USING (order_id)
    WHERE REPLACE(a.transaction_id, '@', '-') = ?
  `).get(match.replace(/-(\d{9})$/, '.$1'));
  const term = JSON.parse(read.quote).accepts[0];
  const [seconds, nanos] = read.transaction_id.split('@')[1].split('.');
  const buyer = mirrorMode === 'wrong' ? '0.0.99' : '0.0.91';
  return Response.json({transactions: [{
    transaction_id: match, nonce: 0, scheduled: false, name: 'CRYPTOTRANSFER', result: 'SUCCESS',
    consensus_timestamp: (BigInt(seconds) + 1n).toString() + '.' + nanos,
    memo_base64: Buffer.from(term.extra.orderId).toString('base64'),
    token_transfers: [], nft_transfers: [], staking_reward_transfers: [], charged_tx_fee: 7,
    transfers: [[buyer, -Number(term.amount)], [term.payTo, Number(term.amount)], [term.extra.feePayer, -7], ['0.0.3', 7]]
      .map(([account, amount]) => ({account, amount, is_approval: false})),
  }]});
});
''' + FIXTURE_SERVER + r'''
if (process.env.FIXTURE_WITHHOLD_SETTLED_RESPONSE === '1') {
  server.prependListener('request', (req, res) => {
    if (!req.headers['payment-signature']) return;
    const end = res.end;
    res.end = function (...args) {
      if (res.statusCode === 200) return res;
      return end.apply(res, args);
    };
  });
}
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
    def listening(self, mode='settled', *, hosted=False, fixture=FIXTURE, **settings):
        command = self.cli if hosted else ['node', '--input-type=module', '-e', fixture, str(self.file), mode]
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

    def test_amnt_startup_requires_its_pin_and_no_provider_credentials(self):
        self.cli[-1] = '--hosted-amnt'
        wrong = subprocess.run(self.cli, cwd=ROOT, env=self.env, capture_output=True, timeout=5)
        self.assertNotEqual(wrong.returncode, 0)
        self.assertFalse(wrong.stdout)
        self.offer()
        with self.listening(hosted=True, NOGRA_CHECKOUT_FEE_PAYER='0.0.10774954') as port:
            status, _, body = self.send(port, '/api/orders/a/payment')
            self.assertEqual(status, 402)
            self.assertEqual(json.loads(body)['accepts'][0]['extra']['feePayer'], '0.0.10774954')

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

    def test_lost_response_then_fresh_signed_transfer_delivers_once(self):
        self.exercise_signed_delivery(worker_claim=False)

    def test_signed_payment_handed_off_by_authenticated_claim(self):
        self.exercise_signed_delivery(worker_claim=True)

    def test_signed_payment_recovers_from_mirror_then_delivers_privately(self):
        self.exercise_signed_delivery(worker_claim=True, mirror_recovery=True)

    def test_provider_confirmation_waits_for_mirror_and_restarts_without_provider(self):
        self.exercise_signed_delivery(worker_claim=True, inline_mirror=True)

    def test_unconfigured_provider_cannot_begin_checkout_or_read_mirror(self):
        self.offer()
        with self.listening(FIXTURE_DISABLE_PROVIDER="1", FIXTURE_MIRROR_MODE="match") as port:
            status, _, raw = self.send(port)
        self.assertEqual((status, json.loads(raw)), (503, {"error": "checkout_not_ready",
                                                          "reason": "provider_transport_unavailable"}))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM fixture_calls").fetchone()[0], 0)
        self.assertIsNone(self.db.execute("SELECT 1 FROM sqlite_schema WHERE name='fixture_mirror_reads'").fetchone())

    def test_one_order_quote_mirror_recovery_seller_projection_and_supplier_decision(self):
        order = json.loads((ROOT / "contracts/examples/order.json").read_text())
        order["delivery_window_secs"] = 180
        order_id = order["order_id"]
        pay_path = f"/api/orders/{order_id}/payment"
        result_path = f"/api/orders/{order_id}/result"
        subprocess.run(["cargo", "build", "--quiet", "--offline", "--locked", "-p", "nogra-intake"],
                       check=True, cwd=ROOT)
        metadata = subprocess.check_output(["cargo", "metadata", "--offline", "--locked", "--no-deps",
                                            "--format-version", "1"], cwd=ROOT)
        intake = Path(json.loads(metadata)["target_directory"]) / "debug/nogra-intake"
        api_token = "testOnlyLocalQuoteApproval1234567890"
        buyer_token = "b" * 64
        buyer_api = quote_http.handler_for(self.file, intake, api_token, buyer_results=True)

        def seller_view(expected):
            before = self.file.read_bytes()
            raw = subprocess.check_output([sys.executable, "-B", "runtime/delivery.py", str(self.file), "status", order_id],
                                          cwd=ROOT)
            self.assertEqual(self.file.read_bytes(), before)
            view = json.loads(raw)
            self.assertEqual(view["stage"], expected)
            self.assertFalse(view["economics"]["sale_recognized"])
            self.assertIsNone(view["economics"]["realized_profit_atomic"])
            for private in (api_token, buyer_token, order["question"], order["documents"][0]["text"]):
                self.assertNotIn(private, raw.decode())
            return view

        def read_result(port, token):
            req = Request(f"http://127.0.0.1:{port}" + result_path,
                          headers={"Authorization": "Bearer " + token})
            try:
                with urlopen(req, timeout=5) as response:
                    return json.load(response)
            except HTTPError as error:
                error.close()
                raise

        with loopback_server(buyer_api) as port:
            req = Request(f"http://127.0.0.1:{port}/api/quotes", data=json.dumps(order).encode(),
                          headers={"Content-Type": "application/json", "Authorization": "Bearer " + api_token,
                                   "Nogra-Result-Token": buyer_token})
            with urlopen(req, timeout=5) as response:
                admitted = json.load(response)
                self.assertEqual(response.getheader("Link"), f'<{result_path}>; rel="result"')
            self.assertEqual(admitted["quote"]["amount_atomic"], "6600")
            seller_view("quote_only")
        self.measure(self.db, order_id)
        self.offer()

        # The test transport verifies a synthetic envelope. No key is created
        # and no cryptographic transaction signature or provider call is made.
        challenge_only = FIXTURE.replace("db, undefined, false, readSettlement",
                                         "db, undefined, true, readSettlement")
        self.assertNotEqual(challenge_only, FIXTURE)
        with self.listening(fixture=challenge_only) as port:
            status, _, body = self.send(port, pay_path)
            self.assertEqual(status, 402)
            quote = json.loads(body)
            envelope = {"x402Version": 2, "resource": quote["resource"],
                        "accepted": quote["accepts"][0], "payload": {}}

            def envelope_header(value):
                return [("Payment-Signature", base64.b64encode(json.dumps(value).encode()).decode())]

            saved = envelope_header(envelope)
            changed = envelope_header(dict(envelope, payload={"retry": "changed bytes"}))
            status, _, body = self.send(port, pay_path, headers=saved)
            self.assertEqual((status, json.loads(body)), (503, {"error": "payments_disabled"}))
        held = seller_view("reserved")
        self.assertEqual((held["reservation"]["slot"], held["admission_binding"]), ("reserved", "exact"))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM payment_attempts").fetchone()[0], 0)

        with self.listening(FIXTURE_MIRROR_MODE="unindexed") as port:
            status, headers, body = self.send(port, pay_path, headers=saved)
            self.assertEqual(status, 202)
            self.assertNotIn("payment-response", headers)
            tx = json.loads(body)["transaction_id"]
        seller_view("settlement_pending")
        with loopback_server(buyer_api) as port, self.assertRaises(HTTPError) as pending:
            read_result(port, buyer_token)
        self.assertEqual(pending.exception.code, 404)
        with self.listening(FIXTURE_DISABLE_PROVIDER="1", FIXTURE_MIRROR_MODE="wrong") as port:
            self.assertEqual(self.send(port, pay_path, headers=saved)[0], 202)
        self.assertEqual(self.db.execute("SELECT count(*) FROM fixture_mirror_reads").fetchone()[0], 2)

        with self.listening(FIXTURE_DISABLE_PROVIDER="1", FIXTURE_MIRROR_MODE="match") as port:
            self.assertEqual(self.send(port, pay_path, headers=changed)[0], 409)
            self.assertEqual(self.db.execute("SELECT count(*) FROM fixture_mirror_reads").fetchone()[0], 2)
            status, headers, body = self.send(port, pay_path, headers=saved)
            self.assertEqual((status, json.loads(body)["transaction_id"]), (200, tx))
            self.assertIn("payment-response", headers)
            self.assertEqual(self.send(port, pay_path, headers=saved)[2], body)
        self.assertEqual(self.db.execute("SELECT count(*) FROM fixture_mirror_reads").fetchone()[0], 3)
        settled = seller_view("settled_awaiting_queue")
        self.assertEqual((settled["settlement"]["transaction_id"], settled["settlement"]["evidence"]), (tx, "mirror_recorded"))

        expected = json.loads((ROOT / "contracts/examples/result.json").read_text())
        outputs = [{key: row[key] for key in ("answer", "evidence")} for row in expected["rows"]]
        self.exercise_worker_claim(order, "0.0.10", intake, outputs)
        with loopback_server(buyer_api) as port:
            self.assertEqual(read_result(port, buyer_token), expected)
            with self.assertRaises(HTTPError) as wrong:
                read_result(port, "c" * 64)
            self.assertEqual(wrong.exception.code, 404)
        delivered = seller_view("delivered")
        self.assertEqual(delivered["delivery"]["receipt_binding"], "matched")
        raw_result, = self.db.execute("SELECT result_json FROM deliveries WHERE order_id=?", (order_id,)).fetchone()
        self.assertEqual(delivered["delivery"]["output_sha256"], hashlib.sha256(raw_result.encode()).hexdigest())
        self.assertEqual(delivered["delivery"]["consumption"], {"documents": len(outputs)})
        self.assertEqual(delivered["recovery"], "none")
        self.assertEqual(self.db.execute("SELECT operation FROM fixture_calls ORDER BY rowid").fetchall(),
                         [("verify",), ("settle",)])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM paid_deliveries").fetchone()[0], 1)

        # The exact same admission also drives the existing price planner. A
        # request for confidential inputs must keep execution on the local route.
        exported = subprocess.check_output(["node", "packages/payments/quote-economics-export.ts", self.file, order_id],
                                           cwd=ROOT)
        digest = hashlib.sha256(exported).hexdigest()
        observed = int(time.time())
        cost = {"minimum_margin_bps": 1500, "costs": {"inference": "3800", "compute": "900", "fees": "300"}}
        offer = {"version": 1, "basis": "fixture", "provider": "hol", "supplier": "uaid:aid:fixture-seller",
                 "purpose": "public_extraction_rubric", "data_scope": "confidential",
                 "admission_sha256": digest, "network": "hedera:mainnet", "asset": "0.0.0",
                 "amount_atomic": "400", "buyer_fee_atomic": "3", "offered_at_unix_s": observed,
                 "expires_at_unix_s": observed + 20, "delivery_seconds": 5,
                 "recipient": "0.0.92", "fee_payer": "0.0.93", "source_url": "https://supplier.invalid/quote",
                 "pricing": {"units": 4, "capacity_units": 4, "unit_price_atomic": "100", "fee_bps": 1, "fixed_fee_atomic": "2"}}
        policy = {"version": 1, "scope": "fixture", "admission_sha256": digest,
                  "units": 4, "max_age_seconds": 20, "supplier_budget_atomic": "403",
                  "local": {"basis": "fixture", "observed_at_unix_s": observed,
                            "valid_until_unix_s": observed + 30, "delivery_seconds": 10,
                            "capacity_units": 4, "unit_cost_atomic": "150"}}
        directory = self.file.parent
        paths = [directory / (name + ".json") for name in ("admission", "costs", "supplier-policy", "supplier-offer")]
        paths[0].write_bytes(exported)
        paths[1].write_text(json.dumps(cost))

        def compare():
            document = json.dumps(offer)
            policy["approvals"] = [{"provider": "hol", "offer_sha256": hashlib.sha256(document.encode()).hexdigest(),
                                    "valid_until_unix_s": observed + 20, "purchase_allowed": True,
                                    "data_scope": "public_only", "data_consent_ref": "https://supplier.invalid/consent",
                                    "commercial_use_allowed": True, "commercial_terms_url": "https://supplier.invalid/terms",
                                    "native_hbar_accepted": True, "hbar_acceptance_url": "https://supplier.invalid/hbar"}]
            paths[2].write_text(json.dumps(policy))
            paths[3].write_text(document)
            before = self.file.read_bytes()
            command = ["node", "packages/payments/supplier-input-cli.ts", "decide", *paths]
            report = json.loads(subprocess.check_output(command, cwd=ROOT))
            self.assertEqual(self.file.read_bytes(), before)
            self.assertEqual((report["spend_authorized"], report["realized_profit_atomic"]), (False, None))
            self.assertNotIn(order["documents"][0]["text"], json.dumps(report))
            return report

        self.assertEqual(compare()["selected"], "local")
        offer["data_scope"] = "public_only"
        comparison = compare()
        self.assertEqual(comparison["selected"], "hol")
        estimate = comparison["candidates"][1]["estimate"]
        self.assertEqual((estimate["input_cost_atomic"], estimate["estimated_contribution_atomic"]), ("403", "1197"))

    def exercise_signed_delivery(self, *, worker_claim, mirror_recovery=False, inline_mirror=False):
        order = json.loads((ROOT / "contracts/examples/order.json").read_text())
        order["delivery_window_secs"] = 180
        order_id = order["order_id"]
        path = f"/api/orders/{order_id}/payment"
        metadata = subprocess.check_output(["cargo", "metadata", "--offline", "--locked", "--no-deps",
                                            "--format-version", "1"], cwd=ROOT)
        intake_bin = Path(json.loads(metadata)["target_directory"]) / "debug/nogra-intake"
        if worker_claim:
            subprocess.run(["cargo", "build", "--quiet", "--offline", "--locked", "-p", "nogra-intake"],
                           check=True, cwd=ROOT)
            buyer_key = secrets.token_hex(32)
            api_key = "privateQuoteListenerFixtureOnly1234"
            buyer_api = quote_http.handler_for(self.file, intake_bin, api_key, buyer_results=True)
            with loopback_server(buyer_api) as port:
                request = Request(f"http://127.0.0.1:{port}/api/quotes", data=json.dumps(order).encode(),
                                  headers={"Content-Type": "application/json", "Authorization": "Bearer " + api_key,
                                           "Nogra-Result-Token": buyer_key})
                with urlopen(request, timeout=5) as response:
                    admitted = json.load(response)
                    self.assertEqual(response.getheader("Link"), f'</api/orders/{order_id}/result>; rel="result"')
        else:
            admitted = json.loads(subprocess.check_output(
                ["cargo", "run", "--quiet", "--offline", "--locked", "-p", "nogra-intake", "--", "--stdin", self.file],
                input=json.dumps(order).encode(), cwd=ROOT))
        self.measure(self.db, order_id)
        self.offer()
        with self.listening() as port:
            status, headers, _ = self.send(port, path)
            self.assertEqual(status, 402)
        expected_terms = {"buyerAccount": "0.0.91", "nodeAccountIds": ["0.0.3"],
                          "orderId": order_id, "resourceUrl": ORIGIN + path, "payTo": "0.0.10",
                          "feePayer": "0.0.20", "maxTinybar": order["max_amount_atomic"]}
        proofs = json.loads(subprocess.check_output(
            ["node", "packages/payments/fixtures/signed-retries.mjs"], cwd=ROOT,
            input=json.dumps({"challenge": headers["payment-required"], "expected": expected_terms}).encode()))
        original, fresh = proofs["original"], proofs["fresh"]
        key = json.dumps(proofs["publicKey"])
        with self.listening("pending" if mirror_recovery else "settled", FIXTURE_BUYER_JWK=key,
                            FIXTURE_MIRROR_MODE="unindexed" if inline_mirror else "") as port:
            # Drop the connection after the signed attempt commits, without reading any response.
            with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as buyer:
                buyer.request("POST", path, headers={"Host": HOST, "Payment-Signature": original["signature"]})
                until = time.monotonic() + 5
                status_query = "SELECT status FROM payment_attempts WHERE order_id=?"
                expected_status = "pending_reconciliation" if mirror_recovery or inline_mirror else "settled"
                while self.db.execute(status_query, (order_id,)).fetchone() != (expected_status,):
                    self.assertLess(time.monotonic(), until, "first payment did not reach expected status")
                    time.sleep(0.01)

        if inline_mirror:
            self.assertEqual(self.db.execute("""
                SELECT provider_success,consensus_timestamp FROM payment_mirror_receipts WHERE order_id=?
            """, (order_id,)).fetchone(), (1, None))
            self.assertEqual(self.db.execute("SELECT count(*) FROM fixture_mirror_reads").fetchone()[0], 1)
            with self.listening(FIXTURE_MIRROR_MODE="wrong", FIXTURE_DISABLE_PROVIDER="1") as port:
                status, response_headers, _ = self.send(port, path, headers=[("Payment-Signature", original["signature"])])
                self.assertEqual(status, 202)
                self.assertNotIn("payment-response", response_headers)
            empty = {"queued": [], "needs_review": [], "missing_tables": []}
            self.assertEqual(recover_settled(self.db, expected_terms["payTo"], intake_bin), empty)

        if mirror_recovery:
            # Reopen the ledger in the reconciler after checkout shuts down. Its
            # in-memory Mirror response must contain the originally signed debit.
            reconcile = """
import { DatabaseSync } from 'node:sqlite';
import { reconcilePayment } from './packages/payments/adapter.ts';
import { mirrorTransactionId } from './packages/payments/mirror.ts';
const [file, orderId, transactionId, principal, buyer] = process.argv.slice(1);
const [seconds, nanos] = transactionId.split('@')[1].split('.');
const record = {
  transaction_id: mirrorTransactionId(transactionId),
  nonce: 0, scheduled: false, name: 'CRYPTOTRANSFER', result: 'SUCCESS',
  consensus_timestamp: (BigInt(seconds) + 1n).toString() + '.' + nanos,
  memo_base64: Buffer.from(orderId).toString('base64'),
  token_transfers: [], nft_transfers: [], staking_reward_transfers: [], charged_tx_fee: 7,
  transfers: [[buyer, -Number(principal)], ['0.0.10', Number(principal)], ['0.0.20', -7], ['0.0.3', 7]]
    .map(([account, amount]) => ({account, amount, is_approval: false})),
};
const db = new DatabaseSync(file);
try {
  const receipt = await reconcilePayment(db, orderId, async () => Response.json({transactions: [record]}));
  console.log(receipt.status);
} finally { db.close(); }
"""
            args = ["node", "--input-type=module", "-e", reconcile, str(self.file), order_id,
                    original["transactionId"], admitted["quote"]["amount_atomic"]]
            self.assertEqual(subprocess.check_output([*args, "0.0.99"], cwd=ROOT, text=True).strip(),
                             "pending_reconciliation")
            empty = {"queued": [], "needs_review": [], "missing_tables": []}
            self.assertEqual(recover_settled(self.db, expected_terms["payTo"], intake_bin), empty)
            self.assertEqual(subprocess.check_output([*args, expected_terms["buyerAccount"]], cwd=ROOT, text=True).strip(),
                             "settled")

        expected_result = json.loads((ROOT / "contracts/examples/result.json").read_text())
        recipient = expected_terms["payTo"]
        empty = {"queued": [], "needs_review": [], "missing_tables": []}
        # A restarted checkout uses new merchant settings; retries must still use the stored binding.
        with self.listening(FIXTURE_BUYER_JWK=key, NOGRA_CHECKOUT_RECIPIENT="0.0.11",
                            NOGRA_CHECKOUT_FEE_PAYER="0.0.21",
                            FIXTURE_DISABLE_PROVIDER="1" if inline_mirror else "",
                            FIXTURE_MIRROR_MODE="match" if inline_mirror else "") as port:
            def assert_fresh_conflicts():
                status, headers, body = self.send(port, path, headers=[("Payment-Signature", fresh["signature"])])
                self.assertEqual((status, json.loads(body)), (409, {"error": "receipt_conflict"}))
                self.assertNotIn("payment-response", headers)

            assert_fresh_conflicts()
            if inline_mirror:
                self.assertEqual(self.db.execute("SELECT count(*) FROM fixture_mirror_reads").fetchone()[0], 2)
                status, _, _ = self.send(port, path, headers=[("Payment-Signature", original["signature"])])
                self.assertEqual(status, 200)
                provider_success, timestamp = self.db.execute("""
                    SELECT provider_success,consensus_timestamp FROM payment_mirror_receipts WHERE order_id=?
                """, (order_id,)).fetchone()
                self.assertEqual(provider_success, 1)
                self.assertRegex(timestamp, r"^[0-9]+\.[0-9]{9}$")
            outputs = [{key: row[key] for key in ("answer", "evidence")} for row in expected_result["rows"]]
            if worker_claim:
                self.exercise_worker_claim(order, recipient, intake_bin, outputs)
            else:
                self.assertEqual(recover_settled(self.db, recipient, intake_bin), dict(empty, queued=[order_id]))
                self.assertEqual(recover_settled(self.db, recipient, intake_bin), empty)
                with patch("delivery.infer", side_effect=outputs) as model:
                    self.assertEqual(dispatch(self.db, "local", "fixture", 0),
                                     {"order_id": order_id, "status": "delivered", "documents": 2})
                    self.assertEqual(dispatch(self.db, "local", "fixture", 0), {"status": "idle"})
                self.assertEqual([call.args[:2] for call in model.call_args_list],
                                 [(order["question"], doc) for doc in order["documents"]])
            self.assertEqual(recover_settled(self.db, recipient, intake_bin), empty)
            assert_fresh_conflicts()
            status, headers, body = self.send(port, path, headers=[("Payment-Signature", original["signature"])])
            receipt = json.loads(body)
            if inline_mirror:
                self.assertEqual(self.db.execute("SELECT count(*) FROM fixture_mirror_reads").fetchone()[0], 3)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(base64.b64decode(headers["payment-response"])),
                             {"success": True, "network": order["network"], "transaction": original["transactionId"]})
            self.assertEqual(receipt, {"order_id": order_id, "status": "settled", "network": order["network"],
                                       "asset": order["asset"], "amount_atomic": admitted["quote"]["amount_atomic"],
                                       "recipient": recipient, "transaction_id": original["transactionId"]})

        if worker_claim:
            with loopback_server(buyer_api) as port:
                request = Request(f"http://127.0.0.1:{port}/api/orders/{order_id}/result",
                                  headers={"Authorization": "Bearer " + buyer_key})
                with urlopen(request, timeout=5) as response:
                    self.assertEqual(json.load(response), expected_result)
        with loopback_server(handler_for(self.file)) as port:
            url = f"http://127.0.0.1:{port}/api/orders/{order_id}"
            with urlopen(url + "/result", timeout=5) as response:
                self.assertEqual(json.load(response), expected_result)
            with urlopen(url + "/snapshot", timeout=5) as response:
                snapshot = json.load(response)
            self.assertEqual((snapshot["status"], snapshot["receipt"]), ("delivered", receipt))
        self.assertEqual(self.db.execute("SELECT operation FROM fixture_calls ORDER BY rowid").fetchall(),
                         [("verify",), ("settle",)])
        for table in ("payment_attempts", "paid_deliveries", "deliveries"):
            self.assertEqual(self.db.execute(f"SELECT order_id FROM {table}").fetchall(), [(order_id,)], table)

    def exercise_worker_claim(self, order, recipient, intake_bin, outputs,
                              *, token="localSignedCheckoutFixture1234567890"):
        order_id = order["order_id"]
        with loopback_server(worker_handler(self.file, token)) as port:
            self.assertIsNone(post(port, "claim", token, {}))  # Opt-in is server-side.
        handler = worker_handler(self.file, token, settled_recipient=recipient, intake_bin=intake_bin)
        with loopback_server(handler) as port:
            with self.assertRaises(PermissionError):
                post(port, "claim", "differentCredential", {})
            self.assertEqual(self.db.execute("SELECT COUNT(*) FROM deliveries").fetchone(), (0,))
            with ThreadPoolExecutor(2) as pool:
                claims = list(pool.map(lambda _: post(port, "claim", token, {"renewable": True}), range(2)))
            self.assertEqual(claims.count(None), 1)
            job = next(claim for claim in claims if claim)
            self.assertEqual((job["order_id"], job["position"], job["document"]), (order_id, 0, order["documents"][0]))
            completed = {"lease": job["lease"], "output": outputs[0], "inference_ms": 1}
            post(port, "complete", token, completed)
            post(port, "complete", token, completed)
        with loopback_server(handler) as port, patch("worker_channel.infer", return_value=outputs[1]) as model:
            self.assertEqual(work_once(port, token, "fixture", 0), "checkpointed")
            self.assertEqual(work_once(port, token, "fixture", 0), "idle")
            model.assert_called_once()
            self.assertEqual(model.call_args.args[:2], (order["question"], order["documents"][1]))
        self.assertEqual(self.db.execute("SELECT reserved_order,reserved_until_s FROM worker_capacity").fetchone(),
                         (None, None))

    def test_bad_reserved_order_does_not_block_an_unrelated_queued_job(self):
        self.offer()
        with self.listening() as port:
            status, _, body = self.send(port)
            self.assertEqual(status, 402)
            quote = json.loads(body)
            payment = {"x402Version": 2, "resource": quote["resource"], "accepted": quote["accepts"][0], "payload": {}}
            proof = base64.b64encode(json.dumps(payment).encode()).decode()
            self.assertEqual(self.send(port, headers=[("Payment-Signature", proof)])[0], 200)

        metadata = subprocess.check_output(["cargo", "metadata", "--offline", "--locked", "--no-deps",
                                            "--format-version", "1"], cwd=ROOT)
        subprocess.run(["cargo", "build", "--quiet", "--offline", "--locked", "-p", "nogra-intake"],
                       cwd=ROOT, check=True)
        intake_bin = Path(json.loads(metadata)["target_directory"]) / "debug/nogra-intake"
        cases = {
            "pending": "UPDATE payment_attempts SET status='pending_reconciliation'",
            "unknown_payment": "DELETE FROM payment_attempts",
            "legacy_payment": "DELETE FROM checkout_bindings",
            "changed_request": "UPDATE admissions SET request_json=request_json || ' ' WHERE order_id='a'",
            "wrong_merchant": "UPDATE payment_orders SET quote=json_set(quote,'$.accepts[0].payTo','0.0.999')",
            "expired_slot": "UPDATE worker_capacity SET reserved_until_s=0",
            "different_deadline": "UPDATE worker_capacity SET reserved_until_s=reserved_until_s+1",
            "invalid_contract": "UPDATE admissions SET request_json=json_remove(request_json,'$.documents') WHERE order_id='a'",
            "receipt_collision": """INSERT INTO paid_deliveries
                SELECT 'b',transaction_id,'{}' FROM payment_attempts WHERE order_id='a'""",
        }
        token = "localBadReservationFixture0123456789"
        for name, change in cases.items():
            with self.subTest(name=name):
                copy = self.file.with_name(name + ".db")
                with closing(sqlite3.connect(copy)) as db:
                    self.db.backup(db)
                    with db:
                        db.execute("INSERT INTO deliveries(order_id,state,queued_s) VALUES('b','queued',1)")
                        db.execute(change)
                        if name == "invalid_contract":
                            # Bind the altered bytes so only the real Rust contract validator can reject the order.
                            raw, = db.execute("SELECT request_json FROM admissions WHERE order_id='a'").fetchone()
                            db.execute("UPDATE checkout_bindings SET request_sha=? WHERE order_id='a'",
                                       (hashlib.sha256(raw.encode()).hexdigest(),))
                    handler = worker_handler(copy, token, settled_recipient="0.0.10", intake_bin=intake_bin)
                    with loopback_server(handler) as port:
                        self.assertEqual(post(port, "claim", token, {})["order_id"], "b")
                        self.assertIsNone(post(port, "claim", token, {}))
                    self.assertEqual(db.execute("SELECT order_id FROM deliveries").fetchall(), [("b",)])
                    self.assertIsNone(db.execute("SELECT 1 FROM paid_deliveries WHERE order_id='a'").fetchone())
