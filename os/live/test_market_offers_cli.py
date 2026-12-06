import contextlib
from io import StringIO
import json
import unittest
from unittest.mock import patch

from market_hosted import HostedOffer, QUOTE_URLS
from marketplace import list_offers


class MarketOffersCliTests(unittest.TestCase):
    def test_exact_ceiling_and_payment_terms(self):
        def model(name, amount, payer=None):
            return HostedOffer(name, amount, '0.0.52', payer, 2048, 128, 1800000000)

        ceiling = 9007199254740993
        offers = [model('lab/c', ceiling + 1), model('lab/b', ceiling), model('lab/a', 1, '0.0.53')]
        stdout = StringIO()
        with patch('marketplace.read_hosted_offers', return_value=offers), contextlib.redirect_stdout(stdout):
            self.assertEqual(list_offers(['--max-tinybar', str(ceiling)]), 0)
        result = json.loads(stdout.getvalue())
        self.assertEqual(result['network'], 'hedera:mainnet')
        self.assertEqual([row['model'] for row in result['models']], ['lab/a', 'lab/b'])
        first, second = result['models']
        self.assertEqual(first['quote_url'], QUOTE_URLS['x402'])
        self.assertEqual(first['fee_payer'], '0.0.53')
        self.assertEqual(second['quote_url'], QUOTE_URLS['hedera_native_transfer'])
        self.assertIsNone(second['fee_payer'])
        self.assertEqual(second['amount_atomic'], str(ceiling))

    def test_empty_directory_and_failed_read_are_distinct(self):
        stdout, stderr = StringIO(), StringIO()
        with contextlib.redirect_stdout(stdout), patch('marketplace.read_hosted_offers', return_value=()):
            self.assertEqual(list_offers([]), 0)
        self.assertEqual(json.loads(stdout.getvalue())['models'], [])
        stdout = StringIO()
        with patch('marketplace.read_hosted_offers', side_effect=TimeoutError), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            self.assertEqual(list_offers([]), 1)
        self.assertEqual(stdout.getvalue(), '')
        self.assertIn('Could not verify', stderr.getvalue())

    def test_invalid_budget_is_rejected_before_fetch(self):
        with contextlib.redirect_stderr(StringIO()), patch('marketplace.read_hosted_offers') as reader:
            for value in ('-1', '9223372036854775808', '0.5'):
                with self.subTest(value=value), self.assertRaises(SystemExit) as failure:
                    list_offers(['--max-tinybar', value])
                self.assertEqual(failure.exception.code, 2)
            reader.assert_not_called()


if __name__ == '__main__':
    unittest.main()
