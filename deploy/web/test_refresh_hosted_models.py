import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('hosted_catalog', Path(__file__).with_name('refresh-hosted-models.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class CatalogTest(unittest.TestCase):
    def test_exact_costs_and_private_supplier_metadata(self):
        model = dict(id='acme/model', name='Model', context_length=4096, architecture={'output_modalities': ['text']},
                     pricing={'prompt': '0.000000123456789', 'completion': '3e-14'}, description='x' * 1200000)
        private = dict(model, id='openrouter/auto', name='Router')
        result = module.catalog(json.dumps({'data': [private, model, model]}))
        self.assertEqual(result['models'], [dict(id='acme/model', name='Model', context=4096, kind='chat',
                                                 input_usd_million='0.123456789', output_usd_million='0.00000003')])
        self.assertNotIn('openrouter', json.dumps(result))

    def test_fails_closed_on_empty_refresh_and_preserves_zero_pricing(self):
        self.assertEqual(module.rate('0'), '0')
        self.assertIsNone(module.rate('-1'))
        with self.assertRaises(ValueError):
            module.catalog('{"data":[]}')
