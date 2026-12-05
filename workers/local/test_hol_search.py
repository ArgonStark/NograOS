from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

import hol_search
import mission_rpc
import supervisor


def reply(data, code=0):
    raw = json.dumps(data).encode()
    return subprocess.CompletedProcess([], code, stdout=b'' if code else raw, stderr=raw if code else b'')


class HolSearchTests(unittest.TestCase):
    def setUp(self):
        for name, value in [(hol_search, ('BUNDLE', Path(__file__))),
                            (hol_search.shutil, ('which', lambda _: '/usr/bin/node'))]:
            p = patch.object(name, *value)
            p.start()
            self.addCleanup(p.stop)

    def test_owner_cli_sends_only_explicit_text_and_preserves_registry_order(self):
        query = 'evidence &limit=500'
        rows = [{'uaid':'uaid:aid:z', 'payment':{'network':{'status':'advertised','value':'base'}}},
                {'uaid':'uaid:aid:a', 'payment':{'network':{'status':'missing','value':None}}}]
        result = {'query':query, 'returned':2, 'broker_returned':3, 'broker_total':10, 'shortlist':rows}
        with patch.object(hol_search.subprocess, 'run', return_value=reply(result)) as node, \
                patch.object(mission_rpc, 'call', side_effect=lambda method, **params:
                             supervisor.dispatch({'version':1, 'method':method, **params})), \
                patch.object(supervisor.terminal, 'open_history', side_effect=AssertionError), \
                redirect_stdout(io.StringIO()) as out:
            self.assertEqual(mission_rpc.cli(['discover-service', query]), 0)
        self.assertEqual(node.call_args.args[0], ['/usr/bin/node', __file__, '--query=' + query, '--limit=5'])
        self.assertEqual(node.call_args.kwargs['env'], {})
        self.assertEqual(node.call_args.kwargs['stdin'], subprocess.DEVNULL)
        self.assertEqual(json.loads(out.getvalue()), {**result, 'status':'listed', 'source':'HOL Registry Broker',
                                                      'claim_status':'registry_advertised'})

    def test_empty_page_and_unavailable_have_different_meanings(self):
        success = {'query':'qa', 'returned':0, 'broker_returned':0, 'broker_total':0, 'shortlist':[]}
        with patch.object(hol_search.subprocess, 'run', return_value=reply(success)):
            result = hol_search.discover('qa')
            self.assertEqual((result['status'], result['shortlist']), ('empty', []))
        for failure, reason in [(reply({'error':'http_error','http_status':302}, 1),'http_error'),
                                (reply({'error':'transport_error'}, 1),'transport_error'),
                                (reply(dict(success, returned=7)),'malformed_response'),
                                (reply(dict(success, broker_total='unknown')),'malformed_response'),
                                (reply(dict(success, returned=1, shortlist=[{'name':'\ud800'}])),'malformed_response')]:
            with self.subTest(reason=reason), patch.object(hol_search.subprocess, 'run', return_value=failure):
                result = hol_search.discover('qa')
                self.assertEqual((result['status'], result['shortlist'], result['reason']), ('unavailable', None, reason))
        with patch.object(hol_search.subprocess, 'run', side_effect=subprocess.TimeoutExpired([], 18)):
            self.assertEqual(hol_search.discover('qa')['reason'], 'timeout')
        with patch.object(hol_search.shutil, 'which', return_value=None):
            self.assertEqual(hol_search.discover('qa')['reason'], 'runtime_unavailable')

    def test_inputs_cannot_select_urls_limits_or_private_context(self):
        base = {'version':1, 'method':'service.discover'}
        with patch.object(hol_search.subprocess, 'run', side_effect=AssertionError):
            for args in [{}, {'query':None}, {'query':' '}, {'query':3}, {'query':'x\n'},
                         {'query':'🧾' * 101}, {'query':'qa','url':'https://example.invalid'},
                         {'query':'qa','mission_id':1}, {'query':'qa','limit':100}]:
                with self.subTest(args=args), self.assertRaises(ValueError):
                    supervisor.dispatch({**base, **args})
        descriptor, = [item for item in supervisor.dispatch({'version':1,'method':'tools.list'})
                       if item['id'] == 'service.discover']
        self.assertEqual((descriptor['scope'], descriptor['effect']), ('owner', 'read'))
        with patch.object(supervisor, 'structured_reply', return_value={'tasks':['service.discover']}), \
                self.assertRaises(ValueError):
            supervisor.plan('Find a service', ['memory', 'disk', 'summary'])
