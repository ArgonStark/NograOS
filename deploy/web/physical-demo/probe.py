#!/usr/bin/env python3
"""Verify one fixed workflow with no signing or spend, and print sanitized evidence."""

import argparse
import hashlib
import json
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


PROTOCOL = 'nograos-fixed-demo-v1'
EXPECTED = {'mesh': ('allow_preview', 'fixed_terms_within_limit', '160000000'),
            'premium': ('deny', 'budget_exceeded', '490000000'),
            'bargain': ('deny', 'unapproved_data_destination', '180000000')}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = build_opener(ProxyHandler({}), NoRedirect())


def require(condition, label):
    if not condition:
        raise ValueError(label)


def request(base, path, *, payload=None, headers=None):
    body = json.dumps(payload).encode() if payload is not None else None
    message = Request(base + path, data=body, headers=headers or {})
    try:
        with OPENER.open(message, timeout=6) as response:
            data = response.read(16 * 1024 + 1)
            if len(data) > 16 * 1024:
                raise ValueError('oversized response')
            return response.status, json.loads(data)
    except HTTPError as error:
        error.close()
        return error.code, {}


def probe(base, origin, offer, revision, wait):
    path = '/api/demo/workflows'
    payload = {'scenario': 'compute-risk', 'offer': offer}
    headers = {'Origin': origin, 'Content-Type': 'application/json'}
    code, waiting = request(base, '/api/demo/status')
    require(code == 200 and waiting['protocol'] == PROTOCOL, 'unexpected status protocol')
    deadline = monotonic() + wait
    while waiting['availability'] in ('cooldown', 'busy', 'unavailable') and monotonic() < deadline:
        sleep(3)
        code, waiting = request(base, '/api/demo/status')
        require(code == 200 and waiting['protocol'] == PROTOCOL, 'unexpected status protocol')
    require(waiting['availability'] == 'ready', 'worker unavailable within configured wait')
    require(request(base, path, payload={**payload, 'prompt': 'arbitrary text'}, headers=headers)[0] == 400, 'unexpected free-form request status')
    wrong_origin = {**headers, 'Origin': 'https://other.invalid'}
    require(request(base, path, payload=payload, headers=wrong_origin)[0] == 403, 'unexpected cross-origin request status')
    require(request(base, '/internal/demo/poll', payload={'worker_revision': revision}, headers=headers)[0] == 404,
            'private poll route should be unavailable to an unauthenticated request')
    code, admitted = request(base, path, payload=payload, headers=headers)
    require(code == 202 and admitted['protocol'] == PROTOCOL and admitted['state'] == 'queued', 'job not admitted')
    identifier = admitted['id']
    token = admitted['read_token']
    require(len(identifier) == 32 and all(char in '0123456789abcdef' for char in identifier), 'invalid admitted job ID')
    require(len(token) == 64 and all(char in '0123456789abcdef' for char in token), 'invalid result capability')
    result_path = path + '/' + identifier
    require(request(base, result_path)[0] == 404, 'result accessible without capability')
    require(request(base, path, payload=payload, headers=headers)[0] == 429, 'cooldown not enforced')
    result_deadline = monotonic() + 180
    while monotonic() < result_deadline:
        code, current = request(base, result_path, headers={'Authorization': 'Bearer ' + token})
        require(code == 200 and current['id'] == identifier and current['offer'] == offer
                and current['protocol'] == PROTOCOL and current['scenario'] == 'compute-risk', 'result bound to different job')
        if current['state'] == 'complete':
            break
        require(current['state'] in ('queued', 'running'), 'worker did not produce measured proof')
        sleep(2)
    else:
        raise ValueError('worker did not finish in time')
    result = current['result']
    digest = result.pop('result_sha256')
    canonical = json.dumps({'id': identifier, 'offer': offer, **result}, sort_keys=True, ensure_ascii=False,
                           separators=(',', ':')).encode()
    require(digest == hashlib.sha256(canonical).hexdigest(), 'result digest mismatch')
    require(result['worker_revision'] == revision, 'worker revision mismatch')
    require(result['payment'] == {'broadcast': False, 'signed': False, 'spend_tinybar': '0'}, 'unexpected payment state')
    guard = result['guard']
    require((guard['decision'], guard['reason'], guard['estimated_total_tinybar']) == EXPECTED[offer]
            and guard['budget_tinybar'] == '200000000', 'unexpected Guard result')
    model = result['model_review']
    require(type(model['input_tokens']) is int and 1 <= model['input_tokens'] <= 1024
            and type(model['output_tokens']) is int and 1 <= model['output_tokens'] <= 256, 'unverified measured usage')
    return {'protocol': PROTOCOL, 'offer': offer, 'result_sha256': digest, **result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', default='http://127.0.0.1:18890')
    parser.add_argument('--origin', default='https://nograos.com')
    parser.add_argument('--offer', choices=tuple(EXPECTED), required=True)
    parser.add_argument('--revision', required=True)
    parser.add_argument('--wait', type=int, default=0)
    args = parser.parse_args()
    target = urlsplit(args.base)
    if ((target.scheme, target.netloc) not in (('https', 'nograos.com'), ('http', '127.0.0.1:18890'))
            or target.path or target.query or target.fragment or len(args.revision) != 40
            or any(char not in '0123456789abcdef' for char in args.revision) or not 0 <= args.wait <= 180):
        parser.error('expected pinned public site or staging loopback, full revision, and wait between 0 and 180 seconds')
    try:
        print(json.dumps(probe(args.base, args.origin, args.offer, args.revision, args.wait), sort_keys=True, indent=2))
    except (ValueError, KeyError, OSError) as exc:
        parser.exit(1, f'demo verification failed ({type(exc).__name__})\n')


if __name__ == '__main__':
    main()
