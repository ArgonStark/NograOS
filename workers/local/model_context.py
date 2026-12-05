#!/usr/bin/env python3
"""Select a measured context budget for the operator's local llama.cpp server."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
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
BENCHMARK_8K = Path(__file__).with_name('benchmarks') / 'model-context-8192-acer.json'
MEASURED_CONTEXTS = (4096, 8192)
CONTEXT_CHOICES = ('auto', *(str(tokens) for tokens in MEASURED_CONTEXTS))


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


def benchmark(path=None):
    with (BENCHMARK if path is None else path).open('rb') as file:
        data = file.read(8193)
    if len(data) > 8192:
        raise ValueError('Invalid local model benchmark.')
    return json.loads(data)


def save_configuration(weights, alias, port, *, context='auto'):
    """Write the owner's supported systemd EnvironmentFile assignments."""
    if not isinstance(weights, str) or not Path(weights).is_absolute():
        raise ValueError('Supply the absolute GGUF path passed to the local server.')
    # systemd EnvironmentFile requires UTF-8 scalar values and excludes BOM and Unicode noncharacters.
    for ch in weights:
        n = ord(ch)
        noncharacter = 0xfdd0 <= n <= 0xfdef or (n & 0xffff) >= 0xfffe
        if n < 32 or n in (127, 0xfeff) or 0xd800 <= n <= 0xdfff or noncharacter:
            raise ValueError('The GGUF path contains a character unsupported in a model environment file.')
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError('The local model port must be 1..65535.')
    if context not in CONTEXT_CHOICES:
        raise ValueError('The requested context has not been measured.')
    measured = benchmark(BENCHMARK_8K) if context == '8192' else benchmark()
    if alias != measured['result']['model']:
        raise ValueError('This alias has no measured local model profile.')
    # An offline server can be configured. Validate the existing file before replacing a working selection.
    try:
        verify_weights(Path(weights), measured['gguf_sha256'])
    except FileNotFoundError:
        raise ValueError('The selected GGUF file is missing.') from None

    config = Path(os.environ.get('XDG_CONFIG_HOME', ''))
    if not config.is_absolute():
        config = Path.home() / '.config'
    config.mkdir(mode=0o700, parents=True, exist_ok=True)
    base = config.stat()
    if base.st_uid != os.getuid() or base.st_mode & 0o022:
        raise ValueError('The user configuration home must be owner-controlled.')
    directory = config / 'nograos'
    directory.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        owner = os.fstat(fd)
        if owner.st_uid != os.getuid() or owner.st_mode & 0o022:
            raise ValueError('The NograOS configuration directory must be owner-controlled.')
        try:
            old = os.stat('model.env', dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            if not stat.S_ISREG(old.st_mode) or old.st_uid != os.getuid() or old.st_nlink != 1:
                raise ValueError('Expected an owner-controlled regular model.env file.')
        # Double-quoted EnvironmentFile values do not expand shell variables or systemd specifiers.
        quoted = weights.replace('\\', '\\\\').replace('"', '\\"')
        content = f'NOGRA_AGENT_GGUF="{quoted}"\nNOGRA_AGENT_MODEL={alias}\nNOGRA_AGENT_MODEL_PORT={port}\n'
        if context != 'auto':
            content += f'NOGRA_AGENT_CONTEXT={context}\n'
        tmp = '.model-' + secrets.token_hex(12)
        pending = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
        try:
            with os.fdopen(pending, 'wb') as stream:
                stream.write(content.encode())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, 'model.env', src_dir_fd=fd, dst_dir_fd=fd)
            os.fsync(fd)
        finally:
            try:
                os.unlink(tmp, dir_fd=fd)
            except FileNotFoundError:
                pass
    finally:
        os.close(fd)
    result = {'status': 'configured', 'alias': alias, 'port': port}
    if context != 'auto':
        result['context_tokens'] = int(context)
    return result


def check_server_path(port, weights):
    supplied = context_fit.request_json(port, '/props')['model_path']
    if not isinstance(supplied, str) or not os.path.isabs(supplied) or Path(supplied) != weights:
        raise context_fit.Unavailable('server_weights_path_mismatch')


def active_context(port, context):
    if context not in CONTEXT_CHOICES:
        raise context_fit.Unavailable('context_not_benchmarked')
    observed = context_fit.idle_context(port)
    if observed not in MEASURED_CONTEXTS:
        raise context_fit.Unavailable('context_not_benchmarked')
    if context != 'auto' and observed != int(context):
        raise context_fit.Unavailable('active_context_mismatch')
    return observed


def profile_memory(context_tokens, measured=None, *, proc=None, mount=None):
    options = {}
    if proc is not None:
        options['proc'] = proc
    if mount is not None:
        options['mount'] = mount
    if context_tokens == 8192:
        benchmark_data = benchmark(BENCHMARK_8K) if measured is None else measured
        options.update(context_tokens=context_tokens, peak_rss_bytes=benchmark_data['peak_rss_bytes'])
    return capacity.measure(**options)


def measure_profile(weights, port, context_tokens=None):
    """Common profile evidence. Callers that will infer must hold the reservation themselves."""
    if context_tokens is None:
        context_tokens = active_context(port, os.environ.get('NOGRA_AGENT_CONTEXT', 'auto'))
    if context_tokens not in MEASURED_CONTEXTS:
        raise context_fit.Unavailable('context_not_benchmarked')
    measured = benchmark() if context_tokens == 4096 else benchmark(BENCHMARK_8K)
    model = measured['result']['model']
    check_server_path(port, weights)
    verify_weights(weights, measured['gguf_sha256'])
    observed = context_fit.profile(port, model, context_tokens=context_tokens)
    if observed != measured['result']['profile_sha256']:
        raise context_fit.Unavailable('unbenchmarked_profile')
    check_server_path(port, weights)
    return measured, observed, profile_memory(context_tokens, measured)


def select_context(weights, port, context, prompt_tokens, output_tokens):
    if (type(port) is not int or not 1 <= port <= 65535
            or type(prompt_tokens) is not int or not 0 <= prompt_tokens <= 2**31 - 1
            or type(output_tokens) is not int or not 1 <= output_tokens <= extract.MAX_OUTPUT_TOKENS):
        raise ValueError('port, prompt token count or output reserve outside the supported range')
    report = {'decision': 'unavailable', 'mode': 'auto' if context == 'auto' else 'manual',
              'requested_context': context, 'selected_context_tokens': None,
              'requested_prompt_tokens': prompt_tokens, 'reserved_output_tokens': output_tokens,
              'candidate_rejections': [{'context_tokens': tokens, 'reason': 'token_budget_exceeds_context'}
                                       for tokens in MEASURED_CONTEXTS if prompt_tokens + output_tokens > tokens]}
    if context not in CONTEXT_CHOICES:
        return {**report, 'reason': 'context_not_benchmarked'}
    if prompt_tokens + output_tokens > (MEASURED_CONTEXTS[-1] if context == 'auto' else int(context)):
        return {**report, 'reason': 'token_budget_exceeds_context'}
    try:
        selected = active_context(port, context)
        if prompt_tokens + output_tokens > selected:
            return {**report, 'reason': 'token_budget_exceeds_context'}
        measured, observed, memory = measure_profile(weights, port, selected)
        report['memory'] = memory
        if memory['slots'] != 1:
            return {**report, 'reason': memory['reason']}
        # A registered worker can own an idle slot. Check the same lock as the local inference client.
        with extract.model_slot(port, exclusive=True):
            pass
        result = {**report, 'decision': 'selected', 'selected_context_tokens': selected,
                  'max_prompt_tokens': selected - output_tokens,
                  'model_id': measured['result']['model_id'], 'model': measured['result']['model'], 'profile_sha256': observed,
                  'gguf_sha256': measured['gguf_sha256']}
        for field in ('near_context_prompt_tokens', 'near_context_elapsed_ms', 'inference_timeout_s'):
            if field in measured:
                result[field] = measured[field]
        return result
    except context_fit.Unavailable as exc:
        return {**report, 'reason': str(exc)}
    except extract.ModelSlotBusy:
        return {**report, 'reason': 'slot_reserved'}
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError, http.client.HTTPException):
        return {**report, 'reason': 'model_or_weights_unavailable'}


def owner_status(output_tokens, context=None, prompt_tokens=0):
    """Owner socket view of the configured profile. No mission input is tokenized or sent."""
    if type(output_tokens) is not int or not 1 <= output_tokens <= extract.MAX_OUTPUT_TOKENS:
        raise ValueError(f'Output reserve must be 1..{extract.MAX_OUTPUT_TOKENS} tokens.')
    if context is not None and context not in CONTEXT_CHOICES:
        raise ValueError('The requested context has not been measured.')
    if type(prompt_tokens) is not int or not 0 <= prompt_tokens < 2**31:
        raise ValueError('Expected a nonnegative prompt token count.')
    result = {'status': 'unavailable', 'reason': None, 'model_id': None, 'profile_sha256': None,
              'context_tokens': None, 'ready_slots': None, 'reserved_output_tokens': output_tokens, 'max_prompt_tokens': None,
              'memory': None}
    weights = Path(os.environ.get('NOGRA_AGENT_GGUF', ''))
    if not weights.is_absolute():
        return {**result, 'reason': 'weights_not_configured'}
    try:
        if not stat.S_ISREG(weights.stat().st_mode):
            return {**result, 'reason': 'weights_not_regular'}
    except FileNotFoundError:
        return {**result, 'reason': 'weights_missing'}
    except OSError:
        return {**result, 'reason': 'weights_unreadable'}
    if os.environ.get('NOGRA_AGENT_MODEL', 'nogra-local') != 'nogra-local':
        return {**result, 'reason': 'model_alias_not_benchmarked'}
    try:
        port = int(os.environ.get('NOGRA_AGENT_MODEL_PORT', '8080'))
    except ValueError:
        port = 0
    if not 1 <= port <= 65535:
        return {**result, 'reason': 'invalid_model_port'}
    requested_context = os.environ.get('NOGRA_AGENT_CONTEXT', 'auto') if context is None else context
    selected = select_context(weights, port, requested_context, prompt_tokens, output_tokens)
    if selected['candidate_rejections']:
        result['candidate_rejections'] = selected['candidate_rejections']
    for field in ('near_context_prompt_tokens', 'near_context_elapsed_ms', 'inference_timeout_s'):
        if field in selected:
            result[field] = selected[field]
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
