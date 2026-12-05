"""Owner-initiated HOL Registry Broker search using the bundled read-only discovery CLI."""
import json
from pathlib import Path
import shutil
import subprocess


BUNDLE = Path(__file__).with_name('hol-search.mjs')
LIMIT = 5
HELPER_TIMEOUT_S = 18
QUERY_UTF16_UNITS = 200
# The helper projects at most five bounded listings from a response of at most 2 MiB.
MAX_REPORT_BYTES = 512 * 1024


def discover(query):
    if (not isinstance(query, str) or not query.strip() or len(query.encode('utf-16-le')) > 2 * QUERY_UTF16_UNITS
            or any(ord(char) < 32 or ord(char) == 127 for char in query)):
        raise ValueError('Provide an explicit HOL query of 1–200 characters without control characters.')
    term = query.strip()
    base = {'source': 'HOL Registry Broker', 'query': term}

    def unavailable(reason, **details):
        return {**base, 'status': 'unavailable', 'shortlist': None, 'reason': reason, **details}

    node = shutil.which('node')
    if not node or not Path(node).is_absolute() or not BUNDLE.is_file():
        return unavailable('runtime_unavailable')
    try:
        # Use the installed helper and a clean environment: no operator credentials, proxies or Node preload.
        process = subprocess.run([node, str(BUNDLE), '--query=' + term, '--limit=' + str(LIMIT)], cwd='/',
                                 env={}, stdin=subprocess.DEVNULL, capture_output=True, timeout=HELPER_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return unavailable('timeout')
    except OSError:
        return unavailable('runtime_unavailable')
    data = process.stderr if process.returncode else process.stdout
    if len(data) > MAX_REPORT_BYTES:
        return unavailable('malformed_response')
    try:
        result = json.loads(data)
        if process.returncode:
            code = result.get('error')
            if code == 'invalid_query':
                raise ValueError('The query is invalid for HOL search.')
            if code == 'http_error' and type(result.get('http_status')) is int:
                return unavailable('http_error', http_status=result['http_status'])
            return unavailable(code if code in ('transport_error', 'malformed_response') else 'helper_error')
        rows = result['shortlist']
        count = result['returned']
        total, hits = result['broker_total'], result['broker_returned']
        if (not isinstance(rows, list) or type(count) is not int or count != len(rows) or not 0 <= count <= LIMIT
                or type(total) is not int or total < 0 or type(hits) is not int or hits < count):
            return unavailable('malformed_response')
        # The owner socket encodes its response as UTF-8. Reject isolated surrogate code units in registry text.
        json.dumps(rows, ensure_ascii=False).encode('utf-8')
        return {**base, 'status': 'listed' if rows else 'empty', 'claim_status': 'registry_advertised',
                'broker_total': total, 'broker_returned': hits,
                'returned': count, 'shortlist': rows}
    except (AttributeError, KeyError, TypeError, json.JSONDecodeError, UnicodeError, RecursionError):
        return unavailable('malformed_response')
