#!/usr/bin/env python3
"""Run one fixed NograOS demo review through a private outbound worker lane."""

import argparse
from contextlib import closing
import hashlib
import hmac
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import time
from threading import Timer
from urllib.parse import urlsplit

from private_demo_store import demo_database, initialize


PROTOCOL = 'nograos-fixed-demo-v1'
SCENARIO = 'compute-risk'
COOLDOWN = 120
HEARTBEAT_TTL = 20
JOB_TTL = 180
RESULT_RETENTION = 900
READ_TIMEOUT = 4
MAX_BODY = 4096
BUDGET = 200_000_000
PRINCIPAL = 130_000_000
FEE = 10_000_000
OFFERS = {'mesh': (20_000_000, True), 'premium': (350_000_000, True), 'bargain': (40_000_000, False)}
REVIEWS = ('budget_fit', 'revise_budget', 'choose_trusted_worker')
ID = re.compile(r'[a-f0-9]{32}')
SECRET = re.compile(r'[a-f0-9]{64}')
REVISION = re.compile(r'[a-f0-9]{40}')
RESULT_PATH = re.compile(r'/api/demo/workflows/([a-f0-9]{32})')
APP_ID = 0x4E474450
SCHEMA = """
CREATE TABLE demo_control (id INTEGER PRIMARY KEY, admitted_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
INSERT INTO demo_control VALUES (1, -9999999999, -9999999999);
CREATE TABLE demo_jobs (id TEXT PRIMARY KEY, offer TEXT NOT NULL, state TEXT NOT NULL,
  deadline INTEGER NOT NULL, reader TEXT NOT NULL, lease TEXT, result TEXT);
"""


class Refusal(ValueError):
    def __init__(self, status, code, retry_after=None):
        super().__init__(code)
        self.status, self.retry_after = status, retry_after


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate field')
        result[key] = value
    return result


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def valid(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def guard(offer):
    price, trusted = OFFERS[offer]
    total = price + PRINCIPAL + FEE
    expected = 'revise_budget' if total > BUDGET else 'choose_trusted_worker' if not trusted else 'budget_fit'
    reasons = {'revise_budget': 'budget_exceeded', 'choose_trusted_worker': 'unapproved_data_destination',
               'budget_fit': 'fixed_terms_within_limit'}
    return {'decision': 'allow_preview' if expected == 'budget_fit' else 'deny', 'reason': reasons[expected],
            'budget_tinybar': str(BUDGET), 'estimated_total_tinybar': str(total)}, expected


def execute(offer, local_reply):
    price, trusted = OFFERS[offer]
    observed = {}

    def recorded(_stage, report):
        observed.update(report)

    result = local_reply(
        'You are assessing a fixed synthetic compute offer. Add the principal, worker price and fee cap. '
        'If the total exceeds the budget, choose revise_budget. '
        'Otherwise if the destination is untrusted, choose choose_trusted_worker. Otherwise choose budget_fit. '
        'Return one JSON object with the review field. You cannot pay, contact or control any worker.',
        canonical({'offer': offer, 'principal_tinybar': PRINCIPAL, 'worker_price_tinybar': price,
                   'fee_cap_tinybar': FEE, 'budget_tinybar': BUDGET, 'trusted_destination': trusted}).decode(),
        {'type': 'object', 'properties': {'review': {'type': 'string', 'enum': list(REVIEWS)}},
         'required': ['review'], 'additionalProperties': False}, 'fixed_demo_review', recorded,
    )
    if (not isinstance(result, dict) or set(result) != {'review'} or result['review'] not in REVIEWS
            or observed.get('reason') != 'usage_verified'):
        raise ValueError('local_proof_unavailable')
    evidence = {'review': result['review'], 'input_tokens': observed.get('prompt_tokens'),
                'output_tokens': observed.get('completion_tokens')}
    check_evidence(evidence)
    return evidence


def check_evidence(value):
    if (not isinstance(value, dict) or set(value) != {'review', 'input_tokens', 'output_tokens'}
            or value['review'] not in REVIEWS or type(value['input_tokens']) is not int
            or not 1 <= value['input_tokens'] <= 1024 or type(value['output_tokens']) is not int
            or not 1 <= value['output_tokens'] <= 256):
        raise Refusal(400, 'invalid_evidence')


class Queue:
    def __init__(self, database, revision, worker_token, *, clock=time.time):
        if not valid(REVISION, revision) or not valid(SECRET, worker_token):
            raise ValueError('one worker revision and a private 32-byte worker token are required')
        self.path = database
        self.revision = revision
        self.worker_digest = digest(worker_token)
        self.clock = clock
        initialize(database, APP_ID, 'public physical', SCHEMA)

    def connect(self):
        return demo_database(self.path, 'rw', APP_ID, 'public physical')

    def worker_authorized(self, token):
        return valid(SECRET, token) and hmac.compare_digest(self.worker_digest, digest(token))

    @staticmethod
    def prune(db, now):
        db.execute("UPDATE demo_jobs SET state='expired',lease=NULL WHERE state IN ('queued','running') AND deadline<=?", (now,))
        db.execute('DELETE FROM demo_jobs WHERE deadline<=?', (now - RESULT_RETENTION,))

    @staticmethod
    def availability(db, now):
        last, heartbeat = db.execute('SELECT admitted_at,heartbeat_at FROM demo_control WHERE id=1').fetchone()
        if db.execute("SELECT 1 FROM demo_jobs WHERE state IN ('queued','running') AND deadline>? LIMIT 1", (now,)).fetchone():
            return 'busy', 5
        if not 0 <= now - heartbeat < HEARTBEAT_TTL:
            return 'unavailable', 5
        if now < last + COOLDOWN:
            return 'cooldown', last + COOLDOWN - now
        return 'ready', None

    def status(self):
        now = int(self.clock())
        with self.connect() as db:
            status, wait = self.availability(db, now)
        return {'protocol': PROTOCOL, 'availability': status, 'retry_after_s': wait}

    def admit(self, value):
        if (not isinstance(value, dict) or set(value) != {'scenario', 'offer'} or value['scenario'] != SCENARIO
                or not isinstance(value['offer'], str) or value['offer'] not in OFFERS):
            raise Refusal(400, 'invalid_demo_intent')
        now = int(self.clock())
        job, token = secrets.token_hex(16), secrets.token_hex(32)
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self.prune(db, now)
            availability, wait = self.availability(db, now)
            if availability != 'ready':
                raise Refusal(503 if availability == 'unavailable' else 429, availability, wait)
            db.execute('INSERT INTO demo_jobs (id,offer,state,deadline,reader) VALUES (?,?,?,?,?)',
                       (job, value['offer'], 'queued', now + JOB_TTL, digest(token)))
            db.execute('UPDATE demo_control SET admitted_at=? WHERE id=1', (now,))
        return {'protocol': PROTOCOL, 'id': job, 'read_token': token, 'state': 'queued', 'expires_at_unix_s': now + JOB_TTL}

    def result(self, job, token):
        if not valid(SECRET, token):
            raise Refusal(404, 'result_unavailable')
        with self.connect() as db:
            row = db.execute('SELECT offer,state,deadline,reader,result FROM demo_jobs WHERE id=?', (job,)).fetchone()
        now = int(self.clock())
        if not row or not hmac.compare_digest(row[3], digest(token)) or row[2] <= now - RESULT_RETENTION:
            raise Refusal(404, 'result_unavailable')
        offer, state, deadline, _, data = row
        if state in ('queued', 'running') and now >= deadline:
            state = 'expired'
        return {'protocol': PROTOCOL, 'id': job, 'scenario': SCENARIO, 'offer': offer, 'state': state,
                'expires_at_unix_s': deadline, **({'result': json.loads(data)} if data else {})}

    def poll(self, value):
        if value != {'worker_revision': self.revision}:
            raise Refusal(409, 'worker_revision_mismatch')
        now = int(self.clock())
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self.prune(db, now)
            db.execute('UPDATE demo_control SET heartbeat_at=? WHERE id=1', (now,))
            row = db.execute("SELECT id,offer,deadline FROM demo_jobs WHERE state='queued' LIMIT 1").fetchone()
            if not row:
                return {'job': None}
            job, offer, deadline = row
            lease = secrets.token_hex(32)
            db.execute("UPDATE demo_jobs SET state='running',lease=? WHERE id=?", (digest(lease), job))
        return {'job': {'id': job, 'offer': offer, 'lease': lease, 'deadline': deadline}}

    def complete(self, value):
        if (not isinstance(value, dict) or set(value) != {'id', 'lease', 'evidence'}
                or not valid(ID, value['id']) or not valid(SECRET, value['lease'])):
            raise Refusal(400, 'invalid_worker_result')
        evidence = value['evidence']
        if evidence is not None:
            check_evidence(evidence)
        now = int(self.clock())
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT offer,state,deadline,lease FROM demo_jobs WHERE id=?', (value['id'],)).fetchone()
            if (not row or row[1] != 'running' or now >= row[2]
                    or not hmac.compare_digest(row[3], digest(value['lease']))):
                raise Refusal(409, 'worker_lease_unavailable')
            result = None
            if evidence is not None:
                verdict, expected = guard(row[0])
                result = {'worker_revision': self.revision, 'guard': verdict, 'model_review': evidence,
                          'agrees_with_guard': evidence['review'] == expected,
                          'payment': {'signed': False, 'broadcast': False, 'spend_tinybar': '0'}}
                result['result_sha256'] = hashlib.sha256(canonical({'id': value['id'], 'offer': row[0], **result})).hexdigest()
            db.execute('UPDATE demo_jobs SET state=?,result=?,lease=NULL WHERE id=?',
                       ('complete' if result else 'failed', canonical(result).decode() if result else None, value['id']))
        return {'saved': True}


def handler(queue, origin):
    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(READ_TIMEOUT)
            self.timer = Timer(READ_TIMEOUT, self.interrupt)
            self.timer.daemon = True
            self.timer.start()

        def interrupt(self):
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

        def finish(self):
            try:
                super().finish()
            finally:
                self.timer.cancel()

        def log_message(self, _format, *_args):
            pass

        def reply(self, status, value, retry_after=None):
            body = canonical(value)
            self.close_connection = True
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            if retry_after is not None:
                self.send_header('Retry-After', str(retry_after))
            self.end_headers()
            self.wfile.write(body)

        def token(self):
            authorization = self.headers.get_all('Authorization') or []
            if len(authorization) == 1 and authorization[0].startswith('Bearer '):
                return authorization[0][7:]
            return None

        def body(self):
            sizes = self.headers.get_all('Content-Length') or []
            if self.headers.get('Transfer-Encoding') or len(sizes) != 1 or not re.fullmatch(r'[1-9][0-9]{0,3}', sizes[0]):
                raise Refusal(400, 'invalid_request_size')
            size = int(sizes[0])
            if size > MAX_BODY:
                raise Refusal(413, 'request_too_large')
            if self.headers.get_content_type() != 'application/json':
                raise Refusal(415, 'json_required')
            data = self.rfile.read(size)
            if len(data) != size:
                raise Refusal(400, 'incomplete_request')
            try:
                return json.loads(data, object_pairs_hook=unique)
            except (ValueError, RecursionError):
                raise Refusal(400, 'invalid_json') from None

        def dispatch(self, method):
            if method == 'GET':
                if self.path == '/api/demo/status':
                    return 200, queue.status()
                match = RESULT_PATH.fullmatch(self.path)
                if match:
                    return 200, queue.result(match[1], self.token())
            elif method == 'POST':
                if self.path == '/api/demo/workflows':
                    if self.headers.get_all('Origin') != [origin]:
                        raise Refusal(403, 'origin_required')
                    return 202, queue.admit(self.body())
                if self.path in ('/internal/demo/poll', '/internal/demo/complete'):
                    if not queue.worker_authorized(self.token()):
                        raise Refusal(404, 'not_found')
                    action = queue.poll if self.path.endswith('/poll') else queue.complete
                    return 200, action(self.body())
            raise Refusal(404, 'not_found')

        def handle_method(self, method):
            try:
                status, result = self.dispatch(method)
                self.reply(status, result)
            except Refusal as error:
                self.reply(error.status, {'error': str(error)}, error.retry_after)
            except sqlite3.Error:
                self.reply(503, {'error': 'queue_unavailable'})
            except OSError:
                pass

        def do_GET(self):
            self.handle_method('GET')

        def do_POST(self):
            self.handle_method('POST')
    return Handler


def private_request(port, token, endpoint, data):
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=6)) as connection:
        connection.request('POST', '/internal/demo/' + endpoint, canonical(data),
                           {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
        response = connection.getresponse()
        raw = response.read(MAX_BODY + 1)
        if response.status != 200 or len(raw) > MAX_BODY:
            raise ValueError('private_queue_unavailable')
        return json.loads(raw, object_pairs_hook=unique)


def worker_once(port, token, revision, local_reply):
    job = private_request(port, token, 'poll', {'worker_revision': revision})['job']
    if job is None:
        return False
    if (not isinstance(job, dict) or set(job) != {'id', 'offer', 'deadline', 'lease'} or not valid(ID, job['id'])
            or not valid(SECRET, job['lease']) or not isinstance(job['offer'], str) or job['offer'] not in OFFERS
            or type(job['deadline']) is not int or not 0 < job['deadline'] - int(time.time()) <= JOB_TTL):
        raise ValueError('invalid_private_queue_job')
    try:
        evidence = execute(job['offer'], local_reply)
    except (ValueError, OSError):
        evidence = None
    private_request(port, token, 'complete', {'id': job['id'], 'lease': job['lease'], 'evidence': evidence})
    return True


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument('--port', type=int, default=18890)
    args.add_argument('--revision', required=True)
    action = args.add_subparsers(dest='action', required=True)
    server = action.add_parser('serve')
    server.add_argument('--database', type=Path, required=True)
    server.add_argument('--origin', default='https://nograos.com')
    action.add_parser('worker').add_argument('--once', action='store_true')
    options = args.parse_args()
    token = os.environ.get('NOGRA_PUBLIC_DEMO_WORKER_TOKEN')
    if not valid(SECRET, token) or not valid(REVISION, options.revision) or not 1 <= options.port <= 65535:
        args.error('configure an approved revision, port and private worker credential')
    if options.action == 'serve':
        origin = urlsplit(options.origin)
        if (origin.scheme not in ('http', 'https') or origin.scheme == 'http' and origin.hostname != '127.0.0.1'
                or not origin.hostname or origin.username or origin.password or origin.path or origin.query or origin.fragment):
            args.error('configure the exact public HTTPS or staging loopback origin')
        queue = Queue(options.database, options.revision, token)
        with HTTPServer(('127.0.0.1', options.port), handler(queue, options.origin)) as httpd:
            httpd.serve_forever()
    else:
        import context_fit
        import mission_context

        weights = Path(os.getenv('NOGRA_AGENT_GGUF', ''))
        model_port = os.getenv('NOGRA_AGENT_MODEL_PORT', '8080')
        if (not weights.is_absolute() or os.getenv('NOGRA_AGENT_MODEL', 'nogra-local') != 'nogra-local'
                or not re.fullmatch(r'[1-9][0-9]{0,4}', model_port) or not 1 <= int(model_port) <= 65535):
            args.error('configure the pinned owner local model before starting the private demo worker')
        model_port = int(model_port)
        while True:
            try:
                health = context_fit.request_json(model_port, '/health', timeout=2)
                props = context_fit.request_json(model_port, '/props', timeout=2)
                if (not isinstance(health, dict) or health.get('status') != 'ok' or not isinstance(props, dict)
                        or props.get('model_path') != str(weights) or not weights.is_file()):
                    raise ValueError('pinned model unavailable')
                worker_once(options.port, token, options.revision, mission_context.reply)
            except (OSError, KeyError, ValueError, http.client.HTTPException):
                if options.once:
                    raise SystemExit('private demo worker could not finish this request') from None
            if options.once:
                break
            time.sleep(2)


if __name__ == '__main__':
    main()
