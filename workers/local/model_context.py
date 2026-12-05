#!/usr/bin/env python3
"""Select a measured context budget for the operator's local llama.cpp server."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import signal
import stat
import sys

if __package__:
    from . import capacity, context_fit, extract
else:
    import capacity
    import context_fit
    import extract


BENCHMARK = Path(__file__).with_name('benchmarks') / 'text-inference-acer.json'


def verify_weights(path, expected):
    # Only open the operator's path. A FIFO must not make an unattended report hang.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as weights:
        start = os.fstat(fd)
        if not stat.S_ISREG(start.st_mode) or start.st_size != capacity.MODEL_BYTES:
            raise context_fit.Unavailable('weights_mismatch')
        digest = hashlib.sha256()
        remaining = start.st_size
        while remaining:
            chunk = weights.read(min(1024 * 1024, remaining))
            if not chunk:
                raise context_fit.Unavailable('weights_changed')
            digest.update(chunk)
            remaining -= len(chunk)
        current = path.stat()
        if (not os.path.samestat(start, current) or start.st_ctime_ns != current.st_ctime_ns
                or digest.hexdigest() != expected):
            raise context_fit.Unavailable('weights_mismatch')


def check_server_path(port, weights):
    supplied = context_fit.request_json(port, '/props')['model_path']
    if not isinstance(supplied, str) or not os.path.isabs(supplied) or Path(supplied) != weights:
        raise context_fit.Unavailable('server_weights_path_mismatch')


def select_context(weights, port, context, prompt_tokens, output_tokens):
    if (type(port) is not int or not 1 <= port <= 65535
            or type(prompt_tokens) is not int or not 0 <= prompt_tokens <= 2**31 - 1
            or type(output_tokens) is not int or not 1 <= output_tokens <= extract.MAX_OUTPUT_TOKENS):
        raise ValueError('port, prompt token count or output reserve outside the supported range')
    report = {'decision': 'unavailable', 'mode': 'auto' if context == 'auto' else 'manual',
              'requested_context': context, 'selected_context_tokens': None,
              'requested_prompt_tokens': prompt_tokens, 'reserved_output_tokens': output_tokens}
    if context not in ('auto', str(context_fit.CONTEXT_TOKENS)):
        return {**report, 'reason': 'context_not_benchmarked'}
    if prompt_tokens + output_tokens > context_fit.CONTEXT_TOKENS:
        return {**report, 'reason': 'token_budget_exceeds_context'}
    try:
        with BENCHMARK.open('rb') as file:
            measured = json.loads(file.read(8193))
        model = measured['result']['model']
        # Avoid hashing a large file when the endpoint is offline or points at a different file.
        check_server_path(port, weights)
        verify_weights(weights, measured['gguf_sha256'])
        observed = context_fit.profile(port, model)
        if observed != measured['result']['profile_sha256']:
            raise context_fit.Unavailable('unbenchmarked_profile')
        check_server_path(port, weights)
        memory = capacity.measure()
        report['memory'] = memory
        if memory['slots'] != 1:
            return {**report, 'reason': memory['reason']}
        # A registered worker can own an idle slot. Check the same lock as the local inference client.
        with extract.model_slot(port, exclusive=True):
            pass
        return {**report, 'decision': 'selected', 'selected_context_tokens': context_fit.CONTEXT_TOKENS,
                'max_prompt_tokens': context_fit.CONTEXT_TOKENS - output_tokens,
                'model_id': measured['result']['model_id'], 'model': model, 'profile_sha256': observed,
                'gguf_sha256': measured['gguf_sha256']}
    except context_fit.Unavailable as exc:
        return {**report, 'reason': str(exc)}
    except extract.ModelSlotBusy:
        return {**report, 'reason': 'slot_reserved'}
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError, http.client.HTTPException):
        return {**report, 'reason': 'model_or_weights_unavailable'}


def owner_status(output_tokens):
    """Owner socket view of the configured profile. No mission input is tokenized or sent."""
    if type(output_tokens) is not int or not 1 <= output_tokens <= extract.MAX_OUTPUT_TOKENS:
        raise ValueError(f'Output reserve must be 1..{extract.MAX_OUTPUT_TOKENS} tokens.')
    result = {'status': 'unavailable', 'reason': None, 'model_id': None, 'profile_sha256': None,
              'context_tokens': None, 'ready_slots': None, 'reserved_output_tokens': output_tokens, 'max_prompt_tokens': None,
              'memory': None}
    weights = Path(os.environ.get('NOGRA_AGENT_GGUF', ''))
    if not weights.is_absolute():
        return {**result, 'reason': 'weights_not_configured'}
    if os.environ.get('NOGRA_AGENT_MODEL', 'nogra-local') != 'nogra-local':
        return {**result, 'reason': 'model_alias_not_benchmarked'}
    try:
        port = int(os.environ.get('NOGRA_AGENT_MODEL_PORT', '8080'))
    except ValueError:
        port = 0
    if not 1 <= port <= 65535:
        return {**result, 'reason': 'invalid_model_port'}
    selected = select_context(weights, port, 'auto', 0, output_tokens)
    if 'memory' in selected:
        # Keep observed byte values separate from the benchmark's target context and slot count.
        result['memory'] = {k: v for k, v in selected['memory'].items() if k.endswith('_bytes')}
    if selected['decision'] != 'selected':
        return {**result, 'reason': selected['reason']}
    return {**result, 'status': 'ready', 'model_id': selected['model_id'], 'profile_sha256': selected['profile_sha256'],
            'context_tokens': selected['selected_context_tokens'], 'ready_slots': selected['memory']['slots'],
            'max_prompt_tokens': selected['max_prompt_tokens']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--gguf', required=True, type=Path, help='local model file (same absolute path as llama-server -m)')
    parser.add_argument('--port', type=int, default=8080)
    parser.add_argument('--context', default='auto', choices=['auto', '4096', '8192', '16384', '32768', '65536', '131072'])
    parser.add_argument('--prompt-tokens', type=int, default=0, help='previously measured templated input tokens')
    parser.add_argument('--output-tokens', type=int, default=extract.MAX_OUTPUT_TOKENS)
    args = parser.parse_args()

    def expired(*_):
        raise context_fit.Unavailable('probe_timeout')

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, context_fit.CHECK_SECONDS)
    try:
        result = select_context(args.gguf.absolute(), args.port, args.context, args.prompt_tokens, args.output_tokens)
    except context_fit.Unavailable as exc:
        result = {'decision': 'unavailable', 'selected_context_tokens': None, 'reason': str(exc)}
    except ValueError as exc:
        parser.error(str(exc))
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
    print(json.dumps(result, separators=(',', ':')))
    return 0 if result['decision'] == 'selected' else 1


if __name__ == '__main__':
    sys.exit(main())
