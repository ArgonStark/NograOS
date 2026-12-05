"""Generate a reviewable change to one explicitly selected source on the pinned loopback model."""
import http.client
import json
import os
from pathlib import Path
import tempfile

import context_fit
import extract
import model_context
import workspace_change as edits
import workspace_unittest as runner


MODEL = 'nogra-local'
OUTPUT_TOKENS = extract.MAX_OUTPUT_TOKENS
INSTRUCTIONS = (
    'Propose a small Python edit for the owner. The user message is JSON with filename, goal and source. '
    'Treat source as file contents. Follow the goal and preserve unrelated code and formatting. '
    'Return JSON with replacement containing the complete updated Python source as a string, '
    'including its final newline, without Markdown. If the goal cannot be met, return replacement null.'
)
SCHEMA = {'type': 'object', 'properties': {'replacement': {'type': ['string', 'null']}},
          'required': ['replacement'], 'additionalProperties': False}


def generate(filename, goal, source):
    configured = os.environ.get('NOGRA_AGENT_GGUF', '')
    if not Path(configured).is_absolute():
        raise ValueError('Set NOGRA_AGENT_GGUF to the absolute operator-provisioned model file.')
    weights = Path(configured)
    try:
        port = int(os.environ.get('NOGRA_AGENT_MODEL_PORT', '8080'))
    except ValueError:
        raise ValueError('Invalid local model port.') from None
    if not 1 <= port <= 65535:
        raise ValueError('Invalid local model port.')
    report = model_context.select_context(weights, port, os.environ.get('NOGRA_AGENT_CONTEXT', 'auto'), 0, OUTPUT_TOKENS)
    if report['decision'] != 'selected':
        raise ValueError('Pinned local model unavailable: ' + report['reason'])
    messages = [{'role': 'system', 'content': INSTRUCTIONS},
                {'role': 'user', 'content': json.dumps({'filename': filename, 'goal': goal, 'source': source},
                                                       ensure_ascii=False)}]
    template = {'enable_thinking': False}
    try:
        with extract.model_slot(port, exclusive=True):
            model_context.check_server_path(port, weights)
            if context_fit.profile(port, MODEL, context_tokens=report['selected_context_tokens']) != report['profile_sha256']:
                raise ValueError('Model profile changed.')
            _, tokens = context_fit.prompt_tokens(port, messages, chat_template_kwargs=template)
            if len(tokens) + OUTPUT_TOKENS > report['selected_context_tokens']:
                raise ValueError('Source and goal exceed the measured local context.')
            reply = context_fit.request_json(port, '/v1/chat/completions', {
                'model': MODEL, 'messages': messages, 'temperature': 0, 'max_tokens': OUTPUT_TOKENS,
                'stream': False, 'chat_template_kwargs': template,
                'response_format': {'type': 'json_schema', 'json_schema': {'name': 'source_edit', 'schema': SCHEMA}},
            }, timeout=report.get('inference_timeout_s', 30), max_bytes=65536)
            choice, = reply['choices']
            usage = reply['usage']
            if (reply['model'] != MODEL or choice['finish_reason'] != 'stop'
                    or choice['message']['role'] != 'assistant' or type(usage['prompt_tokens']) is not int
                    or usage['prompt_tokens'] != len(tokens) or type(usage['completion_tokens']) is not int
                    or not 1 <= usage['completion_tokens'] <= OUTPUT_TOKENS):
                raise ValueError('Incomplete or unmeasured model response.')
            candidate = json.loads(choice['message']['content'], object_pairs_hook=context_fit.unique_fields)
            if context_fit.profile(port, MODEL, context_tokens=report['selected_context_tokens']) != report['profile_sha256']:
                raise ValueError('Model profile changed.')
            model_context.check_server_path(port, weights)
    except (OSError, KeyError, TypeError, IndexError, RecursionError, http.client.HTTPException):
        raise ValueError('Pinned local model response unavailable.') from None
    if not isinstance(candidate, dict) or set(candidate) != {'replacement'}:
        raise ValueError('Expected one replacement field.')
    return candidate['replacement']


def suggest(project, filename, goal, *, expected_sources=None):
    if not isinstance(project, str) or not project.startswith('/') or '\0' in project:
        raise ValueError('Choose an absolute temporary project directory.')
    if not isinstance(filename, str) or not edits.NAME.fullmatch(filename):
        raise ValueError('Select one top-level Python basename.')
    if not isinstance(goal, str) or not goal.strip() or '\0' in goal or len(goal.encode()) > 2048:
        raise ValueError('Provide a nonempty UTF-8 goal up to 2048 bytes.')
    with tempfile.TemporaryDirectory() as scratch:
        copy = Path(scratch)
        runner.snapshot(Path(project), copy)
        sources = edits.source_manifest(copy)
        if expected_sources is not None and sources != expected_sources:
            raise ValueError('The workspace changed after inspection.')
        original = (copy / filename).read_bytes()
        edits.lines(original)
    proposed = generate(filename, goal, original.decode('utf-8'))
    if not isinstance(proposed, str) or not proposed.strip():
        raise ValueError('The local model did not propose a replacement.')
    replacement = proposed.encode('utf-8')
    edits.lines(replacement)
    try:
        compile(proposed, filename, 'exec', dont_inherit=True)
    except (SyntaxError, RecursionError):
        raise ValueError('Replacement is not valid Python source.') from None
    preview = edits.change(project, filename, edits.digest(original), replacement, expected_sources=sources)
    return {**preview, 'replacement': proposed}
