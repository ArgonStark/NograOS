"""Private native Market missions. Execute a measured local job or request an unsigned v2 quote."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time


LIB = Path(__file__).resolve().parent
MODEL = 'nogra-local'
MISSION_ID = re.compile(r'mission-[0-9a-f]{16}')
HEX256 = re.compile(r'[0-9a-f]{64}')
PROMPT_BYTES = 8192
CONTEXT_TOKENS = 4096
QUOTE_PROMPT_BYTES = 128
QUOTE_OUTPUT_TOKENS = 32
STATE_BYTES = 256 * 1024
ERRORS = (OSError, ValueError, TypeError, KeyError, subprocess.TimeoutExpired)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def file_info(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
        raise ValueError('The mission file must be private to your account.')


def read_private(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        file_info(stream.fileno())
        raw = stream.read(STATE_BYTES + 1)
    if len(raw) > STATE_BYTES:
        raise ValueError('The saved mission was too large.')
    return json.loads(raw)


def save(path, value):
    data = canonical(value)
    if len(data) > STATE_BYTES:
        raise ValueError('The mission result was too large.')
    fd, pending = tempfile.mkstemp(prefix='.pending-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(pending, path)
        folder = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(folder)
        finally:
            os.close(folder)
    finally:
        Path(pending).unlink(missing_ok=True)


@contextmanager
def mission_lock(folder):
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('The mission directory must be private to your account.')
    fd = os.open(folder / '.lock', os.O_RDWR | os.O_CREAT | os.O_NONBLOCK | os.O_NOFOLLOW, 0o600)
    try:
        file_info(fd)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('This mission is already running.') from None
        yield
    finally:
        os.close(fd)


def latest(root):
    found = [(path.stat().st_mtime_ns, path.name) for path in root.glob('mission-*')
             if MISSION_ID.fullmatch(path.name) and not path.is_symlink() and (path / 'mission.json').is_file()]
    return max(found)[1] if found else None


def request(goal, limit, budget, seconds):
    if not isinstance(goal, str) or not goal.strip() or '\x00' in goal or len(goal.encode()) > PROMPT_BYTES:
        raise ValueError(f'Enter a prompt of up to {PROMPT_BYTES} UTF-8 bytes.')
    if type(limit) is not int or not 1 <= limit <= 256:
        raise ValueError('Enter an output limit between 1 and 256 tokens.')
    if not isinstance(budget, str) or not re.fullmatch(r'[1-9][0-9]{0,18}', budget) or int(budget) > 2**63 - 1:
        raise ValueError('Enter a positive whole-number ceiling in tinybar.')
    if type(seconds) is not int or not 60 <= seconds <= 120:
        raise ValueError('Enter a supplier quote window between 60 and 120 seconds.')
    return {'version': 2, 'service_id': 'text-inference', 'model': MODEL, 'prompt': goal, 'max_output_tokens': limit,
            'network': 'hedera:mainnet', 'asset': '0.0.0', 'max_amount_atomic': budget, 'delivery_window_secs': seconds}


def saved_state(folder, mid):
    state = read_private(folder / 'mission.json')
    order = state['request']
    if (state['id'] != mid or order != request(order['prompt'], order['max_output_tokens'],
                                             order['max_amount_atomic'], order['delivery_window_secs'])):
        raise ValueError('Invalid saved mission.')
    return state


def quote_preview(root, mid):
    if not isinstance(mid, str) or not MISSION_ID.fullmatch(mid):
        raise ValueError('Unknown mission ID.')
    folder = root / mid
    with mission_lock(folder):
        return saved_state(folder, mid)['request']


def local_worker(order, *flags):
    port = int(os.environ.get('NOGRA_AGENT_MODEL_PORT', '8080'))
    if not 1 <= port <= 65535:
        raise ValueError('Invalid local model port.')
    payload = {key: order[key] for key in ('model', 'prompt', 'max_output_tokens')}
    process = subprocess.run([sys.executable, '-B', str(LIB / 'text_inference.py'), '--port', str(port), *flags],
                             input=canonical(payload), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=65)
    if process.returncode or len(process.stdout) > 128 * 1024:
        raise ValueError('The measured local model could not run this request.')
    return json.loads(process.stdout)


def checked_measurement(result, order):
    profile, count = result['profile_sha256'], result['prompt_tokens']
    if not isinstance(profile, str) or not HEX256.fullmatch(profile) or type(count) is not int or count < 1:
        raise ValueError('Invalid local capacity measurement.')
    return profile, count, count + order['max_output_tokens'] <= CONTEXT_TOKENS


def checked_result(result, order, profile, prompt_tokens):
    usage, output = result['usage'], result['text']
    payload = {key: order[key] for key in ('model', 'prompt', 'max_output_tokens')}
    if (result.get('service_id') != 'text-inference' or result.get('model') != MODEL
            or result.get('profile_sha256') != profile or result.get('request_sha256') != digest(canonical(payload))
            or not isinstance(output, str) or not output.strip() or result.get('output_sha256') != digest(output.encode())
            or not isinstance(result.get('model_id'), str) or not result['model_id']
            or type(result.get('elapsed_ms')) is not int or result['elapsed_ms'] < 0
            or result.get('finish_reason') not in ('stop', 'length')
            or set(usage) != {'prompt_tokens', 'completion_tokens', 'total_tokens'}
            or not all(type(count) is int for count in usage.values()) or usage['prompt_tokens'] != prompt_tokens
            or not 1 <= usage['completion_tokens'] <= order['max_output_tokens']
            or usage['total_tokens'] != prompt_tokens + usage['completion_tokens']):
        raise ValueError('The result did not match the measured local model and token budget.')
    return {key: result[key] for key in ('model_id', 'profile_sha256', 'request_sha256', 'text', 'elapsed_ms',
                                        'finish_reason', 'usage', 'output_sha256')}


def checked_quote(reply, order, now):
    if not isinstance(reply, dict):
        raise ValueError('Invalid supplier quote response.')
    status = reply.get('status')
    if status not in ('quoted', 'quote_expired', 'quote_rejected', 'over_budget'):
        return 'quote_unavailable', None
    terms = reply['quote']
    amount, deadline, order_id = terms['amount_atomic'], terms['deadline_unix_s'], terms['order_id']
    if (not isinstance(amount, str) or not re.fullmatch(r'[1-9][0-9]{0,18}', amount)
            or type(deadline) is not int or deadline < 1 or not isinstance(order_id, str)
            or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', order_id)
            or terms.get('max_amount_atomic') != order['max_amount_atomic']):
        raise ValueError('Invalid quote terms.')
    if deadline <= now or status == 'quote_expired':
        return 'quote_expired', None
    if status != 'quoted' or int(amount) > int(order['max_amount_atomic']):
        return 'quote_rejected', None
    capacity = reply['inference_capacity']
    available_until = capacity.get('valid_until_unix_s')
    state = capacity['state']
    if state == 'available' and (type(available_until) is not int or not now < available_until <= deadline):
        state = 'unavailable'
    if state not in ('available', 'unavailable', 'checking', 'too_large'):
        raise ValueError('Invalid inference capacity observation.')
    return 'quoted', {'order_id': order_id, 'amount_atomic': amount, 'deadline_unix_s': deadline,
                      'capacity': state, 'capacity_until': available_until if state == 'available' else None}


def run(root, inquire, *, goal=None, mid=None, limit=32, budget='16000', seconds=60, allow_quote=False,
        approved_request=None, worker=local_worker, clock=time.time):
    if mid is None:
        order = request(goal, limit, budget, seconds)
        mid = 'mission-' + secrets.token_hex(8)
        folder = root / mid
        folder.mkdir(mode=0o700)
        state = {'id': mid, 'request': order, 'route': None, 'status': 'created', 'result': None, 'timeline': []}
    else:
        if not isinstance(mid, str) or not MISSION_ID.fullmatch(mid) or goal is not None:
            raise ValueError('Retry with the saved mission ID and no new prompt.')
        folder = root / mid
        state = None
    record = folder / 'mission.json'
    with mission_lock(folder):
        if state is None:
            state = saved_state(folder, mid)
            order = state['request']
        if approved_request is not None and approved_request != order:
            raise ValueError('The prompt changed after approval. Reopen the saved mission.')

        def transition(status, reason):
            state['status'] = status
            state['timeline'] = (state['timeline'] + [{'at_unix_s': int(clock()), 'status': status, 'reason': reason}])[-24:]
            save(record, state)

        if state['status'] in ('completed', 'quote_expired', 'quote_rejected'):
            return state
        if state['route'] == 'quote':
            quote = state['result']
            if quote and quote['deadline_unix_s'] <= int(clock()):
                transition('quote_expired', 'The original quote expired. Start a new mission for a new price.')
                return state
            if not allow_quote:
                return state
        else:
            transition('measuring', 'Checking exact prompt tokens and the local model slot.')
            try:
                profile, count, fits = checked_measurement(worker(order, '--measure-only'), order)
            except ERRORS:
                fits = False
                reason = 'A compatible local model slot was unavailable.'
            else:
                reason = 'The measured prompt and output budget exceed the local model context.'
            if fits:
                state['route'] = 'local'
                transition('running', f'Local model measured {count} input tokens. Reserved {order["max_output_tokens"]} output tokens.')
                try:
                    result = worker(order, '--expected-profile', profile, '--expected-prompt-tokens', str(count))
                    state['result'] = checked_result(result, order, profile, count)
                except ERRORS:
                    transition('local_unavailable', 'The measured local execution could not be verified. Retry this mission.')
                else:
                    transition('completed', 'Local output and token usage were verified.')
                return state
            if not allow_quote:
                transition('local_unavailable', f'{reason} Choose the supplier quote option to share this prompt.')
                return state
            if len(order['prompt'].encode()) > QUOTE_PROMPT_BYTES or order['max_output_tokens'] > QUOTE_OUTPUT_TOKENS:
                transition('local_unavailable', f'{reason} The supplier pilot accepts {QUOTE_PROMPT_BYTES} bytes and '
                           f'{QUOTE_OUTPUT_TOKENS} output tokens. Start a shorter mission to request a quote.')
                return state
            state['route'] = 'quote'
            transition('requesting_quote', 'The owner authorized sending this prompt for a supplier quote.')

        order_file = folder / 'order.json'
        try:
            saved_order = read_private(order_file)
        except FileNotFoundError:
            save(order_file, order)
        else:
            if saved_order != order:
                raise ValueError('The quote request no longer matches the original mission.')
        try:
            status, result = checked_quote(inquire(folder), order, int(clock()))
            previous = state['result']
            if previous and result and any(previous[key] != result[key]
                                           for key in ('order_id', 'amount_atomic', 'deadline_unix_s')):
                raise ValueError('The quote changed its saved terms.')
        except ERRORS:
            status, result = 'quote_unavailable', None
        if result is not None:
            state['result'] = result
        transition(status, {
            'quoted': 'Verified unsigned inference quote received.',
            'quote_unavailable': 'No verified quote came back. Retry with explicit permission for this prompt.',
            'quote_expired': 'The original quote expired. Start a new mission for a new price.',
            'quote_rejected': 'The supplier could not honor the saved ceiling or delivery window.',
        }[status])
        return state


def summary(state, now=None):
    now = int(time.time()) if now is None else now
    lines = [f"{state['id']} · {state['status']} · {state['route'] or 'local capacity check'}"]
    lines.extend(event['reason'] for event in state['timeline'][-3:])
    result = state['result']
    if state['status'] == 'completed' and result:
        usage = result['usage']
        lines += [f"{result['model_id']} · {result['elapsed_ms']} ms · {usage['prompt_tokens']} input / "
                  f"{usage['completion_tokens']} output tokens · {result['finish_reason']}",
                  'External spend: 0 tinybar. Local compute cost is unmeasured.',
                  f"Output SHA-256: {result['output_sha256']}", '', result['text']]
    elif state['route'] == 'quote' and result:
        capacity = result['capacity'] if state['status'] == 'quoted' else 'unavailable'
        if capacity == 'available' and result['capacity_until'] <= now:
            capacity = 'unavailable'
        expiry = time.strftime('%H:%M:%S UTC', time.gmtime(result['deadline_unix_s']))
        lines += [f"Saved inference quote {result['order_id']}: {int(result['amount_atomic']):,} tinybar"
                  f" · capacity {capacity} · expires {expiry}",
                  'Unsigned quote only. External spend: 0 tinybar.']
    return '\n'.join(lines)


def cli(root, inquire, argv):
    parser = argparse.ArgumentParser(prog='nogra-market mission', description='Execute or recover a native economic mission.')
    parser.add_argument('--id', help='Read or retry an existing mission without stdin')
    parser.add_argument('--max-output-tokens', type=int, default=32)
    parser.add_argument('--budget', default='16000', help='Supplier quote ceiling in tinybar')
    parser.add_argument('--seconds', type=int, default=60)
    parser.add_argument('--allow-quote', action='store_true', help='Allow this invocation to send the prompt for a quote')
    args = parser.parse_args(argv)
    try:
        goal = None
        if args.id is None:
            goal = sys.stdin.buffer.read(PROMPT_BYTES + 1).decode('utf-8').strip()
        result = run(root, inquire, goal=goal, mid=args.id, limit=args.max_output_tokens, budget=args.budget,
                     seconds=args.seconds, allow_quote=args.allow_quote)
    except ERRORS as error:
        parser.exit(2, f'{error}\n')
    print(summary(result))
    return int(result['status'] not in ('completed', 'quoted'))
