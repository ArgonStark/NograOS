"""Exercise the synthetic supplier quote and receipt against a real Rust admission."""
import base64
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest


ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / 'packages/payments/supplier-input-cli.ts'


class SupplierInputAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        build = subprocess.check_output(['cargo', 'build', '--offline', '--locked', '-p', 'nogra-intake',
                                        '--message-format=json'], cwd=ROOT, timeout=60)
        cls.bin, = [entry['executable'] for entry in map(json.loads, build.splitlines()) if entry.get('executable')]

    def test_decide_two_suppliers_and_local_against_a_real_export(self):
        with TemporaryDirectory() as work:
            path = Path(work)
            order = json.loads((ROOT / 'contracts/examples/order.json').read_text(encoding='utf-8'))
            order.update(order_id='supplier-private-test-order', delivery_window_secs=180)
            order_file = self.write_json(path / 'order.json', order)
            database = path / 'orders.sqlite3'
            subprocess.check_output([self.bin, database, order_file], cwd=ROOT, timeout=10)
            before = database.read_bytes()
            admission = path / 'admission.json'
            admission.write_bytes(subprocess.check_output(['node', 'packages/payments/quote-economics-export.ts',
                                                           database, order['order_id']], cwd=ROOT, timeout=10))
            pin = hashlib.sha256(admission.read_bytes()).hexdigest()
            costs = self.write_json(path / 'costs.json', {'minimum_margin_bps': 1500,
                                    'costs': {'inference': '3800', 'compute': '900', 'fees': '300'}})
            now = int(time.time())
            exact = {'version': 1, 'basis': 'fixture', 'purpose': 'public_extraction_rubric', 'data_scope': 'public_only',
                     'admission_sha256': pin, 'network': 'hedera:mainnet', 'asset': '0.0.0', 'amount_atomic': '400',
                     'buyer_fee_atomic': '100', 'offered_at_unix_s': now - 1, 'expires_at_unix_s': now + 60,
                     'delivery_seconds': 5, 'recipient': '0.0.592', 'fee_payer': '0.0.593',
                     'source_url': 'https://fixture.invalid/private-price'}
            rhizo = self.write_json(path / 'rhizo.json', dict(exact, provider='rhizo',
                                   supplier='nvidia/nemotron-3.5-bolt', amount_atomic='1'))
            other = self.write_json(path / 'hol.json', dict(exact, provider='hol', supplier='uaid:aid:fixture-private'))
            approved = {'provider': 'hol', 'offer_sha256': hashlib.sha256(other.read_bytes()).hexdigest(),
                        'valid_until_unix_s': now + 60, 'purchase_allowed': True, 'data_scope': 'public_only',
                        'data_consent_ref': 'https://fixture.invalid/consent', 'commercial_use_allowed': True,
                        'commercial_terms_url': 'https://fixture.invalid/terms', 'native_hbar_accepted': True,
                        'hbar_acceptance_url': 'https://fixture.invalid/hbar'}
            owner = self.write_json(path / 'owner.json', {'version': 1, 'scope': 'fixture', 'admission_sha256': pin,
                                    'supplier_budget_atomic': '500', 'local': {'basis': 'fixture', 'observed_at_unix_s': now,
                                    'valid_until_unix_s': now + 60, 'input_cost_atomic': '550', 'delivery_seconds': 10},
                                    'approvals': [approved]})
            cmd = ['node', CLI, 'decide', admission, costs, owner, rhizo, other]
            output = subprocess.check_output(cmd, cwd=ROOT, timeout=10).decode('utf-8')
            report = json.loads(output)
            local, discounted, chosen = report['candidates']
            self.assertEqual((report['selected'], local['decision'], discounted['reason'], chosen['estimate']['input_cost_atomic']),
                             ('hol', 'accept', 'owner_approval_missing', '500'))
            self.assertEqual(chosen['estimate']['estimated_contribution_atomic'], '1100')
            self.assertEqual((report['spend_authorized'], report['realized_profit_atomic']), (False, None))
            for private in (order['order_id'], order['documents'][0]['text'], pin, 'uaid:aid:fixture-private',
                            '0.0.592', 'https://fixture.invalid'):
                self.assertNotIn(private, output)
            with other.open('ab') as stream:
                stream.write(b'\n')
            fallback = json.loads(subprocess.check_output(cmd, cwd=ROOT, timeout=10))
            self.assertEqual((fallback['selected'], fallback['candidates'][2]['reason']), ('local', 'quote_digest_mismatch'))
            self.assertEqual(database.read_bytes(), before)
            print(json.dumps({'scope': 'fixture', 'selected': report['selected'],
                  'discounted_rejected': discounted['reason'], 'selected_input_cost_atomic': chosen['estimate']['input_cost_atomic'],
                  'estimated_contribution_atomic': chosen['estimate']['estimated_contribution_atomic'],
                  'fallback_after_digest_change': fallback['selected'], 'spend_authorized': report['spend_authorized']}), flush=True)

    def test_planned_cost_and_mock_receipt_stay_out_of_realized_revenue(self):
        with TemporaryDirectory() as work:
            path = Path(work)
            order = json.loads((ROOT / 'contracts/examples/order.json').read_text(encoding='utf-8'))
            order['delivery_window_secs'] = 180
            order_file = path / 'order.json'
            order_file.write_text(json.dumps(order), encoding='utf-8')
            orders = path / 'orders.sqlite3'
            subprocess.check_output([self.bin, orders, order_file], cwd=ROOT, timeout=10)
            with closing(sqlite3.connect(orders)) as db:
                db.executescript('''
                    CREATE TABLE payment_attempts (order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE, status TEXT);
                    CREATE TABLE deliveries (order_id TEXT PRIMARY KEY, state TEXT, result_json TEXT);
                    CREATE TABLE paid_deliveries (order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE, receipt_json TEXT);
                    CREATE TABLE payment_orders (order_id TEXT PRIMARY KEY, quote TEXT);
                ''')
            before = orders.read_bytes()
            admission = path / 'admission.json'
            admission.write_bytes(subprocess.check_output(['node', 'packages/payments/quote-economics-export.ts',
                                                           orders, order['order_id']], cwd=ROOT, timeout=10))
            costs = self.write_json(path / 'costs.json', {'minimum_margin_bps': 1500,
                                    'costs': {'inference': '3800', 'compute': '900', 'fees': '300'}})
            now = int(time.time())
            offer = {'scope': 'fixture', 'provider': 'rhizo', 'model': 'nvidia/nemotron-3.5-bolt',
                     'quote_id': 'synthetic-quote-1', 'purchase_id': 'synthetic-input-1', 'network': 'hedera:mainnet',
                     'asset': '0.0.0', 'buyer': '0.0.91', 'recipient': '0.0.92', 'fee_payer': '0.0.93',
                     'amount_atomic': '400', 'buyer_fee_estimate_atomic': '100', 'offered_at_unix_s': now - 4,
                     'expires_at_unix_s': now + 60, 'delivery_seconds': 5,
                     'transaction_id': f'0.0.93@{now - 3}.000000001'}
            offer_file = self.write_json(path / 'offer.json', offer)
            command = ['node', CLI, 'fixture', admission, costs, offer_file]
            for principal, decision in [('400', 'accept'), ('700', 'reprice'), ('3900', 'deny')]:
                self.write_json(offer_file, dict(offer, amount_atomic=principal))
                report = json.loads(subprocess.check_output(command, cwd=ROOT, timeout=10))
                self.assertEqual(report['decision'], decision)
                self.assertEqual(report['scope'], 'fixture')
                self.assertEqual(report['order_id'], order['order_id'])
            self.write_json(offer_file, offer)

            artifact = path / 'artifact.txt'
            artifact.write_text('Synthetic public-input rubric.', encoding='utf-8')
            receipt = self.write_json(path / 'receipt.json', dict(scope='fixture', quote_id=offer['quote_id'],
                purchase_id=offer['purchase_id'], transaction_id=offer['transaction_id'],
                artifact_sha256=hashlib.sha256(artifact.read_bytes()).hexdigest()))
            mirror = self.write_json(path / 'mirror.json', {'transactions': [{
                'transaction_id': f'0.0.93-{now - 3}-000000001', 'consensus_timestamp': f'{now - 2}.000000001',
                'result': 'SUCCESS', 'name': 'CRYPTOTRANSFER', 'nonce': 0, 'scheduled': False,
                'parent_consensus_timestamp': None, 'memo_base64': base64.b64encode(offer['purchase_id'].encode()).decode(),
                'charged_tx_fee': 7, 'token_transfers': [], 'nft_transfers': [], 'staking_reward_transfers': [],
                'assessed_custom_fees': [], 'transfers': [{'account': account, 'is_approval': False, 'amount': amount}
                    for account, amount in [('0.0.91', -400), ('0.0.92', 400), ('0.0.93', -7), ('0.0.98', 7)]],
            }]})
            journal = path / 'fixture-receipts.sqlite3'
            record = [*command, receipt, artifact, mirror, journal]
            original = json.loads(subprocess.check_output(record, cwd=ROOT, timeout=10))
            restarted = json.loads(subprocess.check_output(record, cwd=ROOT, timeout=10))
            first = original['fulfillment']
            second = restarted['fulfillment']
            self.assertEqual((first['status'], second['status']), ('recorded', 'replayed'))
            self.assertEqual(first['receipt'], second['receipt'])
            self.assertNotIn('cost_item', first['receipt'])
            self.assertNotIn(order['documents'][0]['text'], json.dumps(original))
            self.assertNotIn(artifact.read_text(), json.dumps(original))
            with closing(sqlite3.connect(journal)) as db:
                self.assertEqual(db.execute('SELECT count(*) FROM fixture_supplier_receipts').fetchone(), (1,))
            rejected = subprocess.run([*record[:-1], orders], cwd=ROOT, capture_output=True, timeout=10)
            self.assertEqual(rejected.returncode, 2)
            self.assertEqual(orders.read_bytes(), before)
            actual = json.loads(subprocess.check_output([sys.executable, '-B', 'packages/payments/realized-revenue.py',
                                                         orders, '--market-summary'], cwd=ROOT, timeout=10))
            self.assertEqual(actual['independent_sales'], 0)
            self.assertIsNone(actual['verified_input_purchases_atomic'])
            self.assertIsNone(actual['operating_profit_atomic'])
            self.assertEqual(orders.read_bytes(), before)
            print(json.dumps({
                'scope': 'fixture', 'sale_price_atomic': original['preview']['estimate']['sale_price_atomic'],
                'supplier_principal_atomic': offer['amount_atomic'], 'buyer_fee_estimate_atomic': offer['buyer_fee_estimate_atomic'],
                'minimum_sale_atomic': original['preview']['estimate']['minimum_sale_atomic'],
                'estimated_contribution_atomic': original['preview']['estimate']['estimated_contribution_atomic'],
                'receipt': second['status'], 'fixture_receipts': 1, 'realized_independent_sales': 0, 'realized_profit_atomic': None,
            }), flush=True)

    @staticmethod
    def write_json(path, value):
        path.write_text(json.dumps(value), encoding='utf-8')
        return path
