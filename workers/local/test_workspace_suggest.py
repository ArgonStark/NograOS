from contextlib import ExitStack, redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import context_fit
import mission_rpc
import supervisor
import workspace_change as edits
import workspace_suggest as suggest


class SuggestionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.old = 'def total(a):\n    return sum(a) + 1\n'
        self.new = 'def total(a):\n    return sum(a)\n'
        (self.root / 'project.py').write_text(self.old)
        (self.root / 'test_project.py').write_text('# unrelated source bytes')
        self.args = (str(self.root), 'project.py', 'Correct the off-by-one error.')

    def test_owner_cli_produces_a_bound_preview_and_only_sends_selected_source(self):
        with patch.object(suggest, 'generate', return_value=self.new) as generate, \
                patch.object(mission_rpc, 'call', side_effect=lambda method, **params: supervisor.dispatch(
                    {'version': 1, 'method': method, **params})), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(mission_rpc.cli(['workspace-suggest', *self.args]), 0)
        generate.assert_called_once_with('project.py', self.args[-1], self.old)
        result = json.loads(out.getvalue())
        expected = edits.change(self.root, 'project.py', edits.digest(self.old.encode()), self.new.encode())
        self.assertEqual(result, {**expected, 'replacement': self.new})
        self.assertEqual((self.root / 'project.py').read_text(), self.old)

    def test_malformed_selection_and_candidate(self):
        with patch.object(suggest, 'generate') as generate:
            for args in [(self.args[0], '../x.py', 'do it'), (5, 'x.py', 'do it'), (*self.args[:2], None),
                         (*self.args[:2], 'x' * 2049), (*self.args[:2], ''), ('/tmp', 'project.py', 'repair')]:
                with self.subTest(args=args), self.assertRaises((ValueError, OSError)):
                    suggest.suggest(*args)
            generate.assert_not_called()
            for candidate in (None, {}, '', ' ', self.old, 'return 1', chr(0), 'x' * (edits.MAX_SOURCE + 1)):
                with self.subTest(candidate=str(candidate)[:10]), self.assertRaises(ValueError):
                    generate.return_value = candidate
                    suggest.suggest(*self.args)
        with self.assertRaises(SystemExit), redirect_stdout(io.StringIO()), patch('sys.stderr', new_callable=io.StringIO):
            mission_rpc.cli(['workspace-suggest', str(self.root), 'project.py'])

    def test_model_plan_cannot_request_owner_suggestions(self):
        descriptor, = [tool for tool in supervisor.dispatch({'version': 1, 'method': 'tools.list'})
                       if tool['id'] == 'workspace.suggest']
        self.assertEqual((descriptor['scope'], descriptor['effect']), ('owner', 'propose'))
        with patch.object(supervisor, 'structured_reply', return_value={'tasks': ['workspace.suggest']}), \
                patch.object(suggest, 'generate') as model, self.assertRaises(ValueError):
            supervisor.plan('Change a file', ['memory', 'disk', 'summary'])
        model.assert_not_called()

    def test_changed_tests_during_inference_reject_the_proposal(self):
        def generate(*_):
            (self.root / 'test_project.py').write_text('# new test')
            return self.new
        with patch.object(suggest, 'generate', side_effect=generate), self.assertRaisesRegex(ValueError, 'workspace changed'):
            suggest.suggest(*self.args)

    def test_context_measurement_and_response_guards(self):
        port = 19282
        reply = {'choices': [{'finish_reason': 'stop', 'message': {'role': 'assistant',
                  'content': json.dumps({'replacement': self.new})}}], 'model': suggest.MODEL,
                 'usage': {'prompt_tokens': 100, 'completion_tokens': 24}}
        budget = {'decision': 'selected', 'selected_context_tokens': 4096, 'profile_sha256': 'pinned'}
        with ExitStack() as stack:
            stack.enter_context(patch.dict(os.environ, NOGRA_AGENT_GGUF='/selected/model.gguf', NOGRA_AGENT_MODEL_PORT=str(port)))
            selection = stack.enter_context(patch.object(suggest.model_context, 'select_context', return_value=budget))
            scope = stack.enter_context(patch.object(suggest.extract, 'model_slot'))
            stack.enter_context(patch.object(suggest.model_context, 'check_server_path'))
            profile = stack.enter_context(patch.object(context_fit, 'profile', return_value='pinned'))
            measure = stack.enter_context(patch.object(context_fit, 'prompt_tokens', return_value=('formatted', [1]*100)))
            endpoint = stack.enter_context(patch.object(context_fit, 'request_json', return_value=reply))
            self.assertEqual(suggest.generate('project.py', 'Fix total', self.old), self.new)
            scope.assert_called_once_with(port, exclusive=True)
            server_port, path, payload = endpoint.call_args.args
            self.assertEqual((server_port, path), (port, '/v1/chat/completions'))
            self.assertEqual(measure.call_args.args, (port, payload['messages']))
            self.assertEqual(measure.call_args.kwargs['chat_template_kwargs'], payload['chat_template_kwargs'])
            self.assertEqual(payload['chat_template_kwargs'], {'enable_thinking': False})
            self.assertEqual(json.loads(payload['messages'][1]['content']), {'filename':'project.py', 'goal':'Fix total', 'source':self.old})
            for bad in [dict(reply, model='other'), dict(reply, choices=[]),
                        dict(reply, usage={'prompt_tokens':101, 'completion_tokens':24}),
                        dict(reply, choices=[dict(reply['choices'][0], finish_reason='length')])]:
                endpoint.return_value = bad
                with self.assertRaises(ValueError):
                    suggest.generate('project.py', 'Fix total', self.old)
            endpoint.reset_mock()
            measure.return_value = ('formatted', [1] * (4096 - suggest.OUTPUT_TOKENS + 1))
            with self.assertRaisesRegex(ValueError, 'exceed'):
                suggest.generate('project.py', 'Fix total', self.old)
            endpoint.assert_not_called()
            profile.return_value = 'wrong'
            with self.assertRaisesRegex(ValueError, 'profile changed'):
                suggest.generate('project.py', 'Fix total', self.old)
            selection.return_value = {'decision':'unavailable', 'reason':'slot_reserved'}
            with self.assertRaisesRegex(ValueError, 'slot_reserved'):
                suggest.generate('project.py', 'Fix total', self.old)
            endpoint.assert_not_called()
