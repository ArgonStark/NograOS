#!/usr/bin/env python3
"""Publish bounded, read-only supplier metadata as a NograOS model planning catalog."""
import argparse
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, localcontext
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import tempfile

MAX_BYTES = 4 * 1024 * 1024
MODEL = re.compile(r'[a-zA-Z0-9~][a-zA-Z0-9_./:+~-]{0,199}')


def rate(value):
    if value in ('-1', None):
        return None
    if not isinstance(value, str) or not re.fullmatch(r'\d{1,20}(?:\.\d{1,30})?(?:[eE][+-]?\d{1,2})?', value):
        raise ValueError('invalid token price')
    with localcontext() as ctx:
        ctx.prec = 64
        price = Decimal(value) * 1_000_000
        if price.adjusted() > 25 or price.adjusted() < -45:
            raise ValueError('out-of-range token price')
        return format(price.normalize(), 'f')


def catalog(raw):
    rows = json.loads(raw)['data']
    if not isinstance(rows, list) or not 1 <= len(rows) <= 5000:
        raise ValueError('invalid catalog size')
    models = {}
    for row in rows:
        try:
            model, name = row['id'], row['name']
            if not isinstance(model, str) or not MODEL.fullmatch(model) or not isinstance(name, str) or not 0 < len(name) <= 200:
                continue
            if model.startswith('~') or 'openrouter' in (model + name).lower() or model in models:
                continue
            modes = row['architecture']['output_modalities']
            if not isinstance(modes, list) or not modes: continue
            kind = next((mode for mode in ('image', 'video', 'audio', 'text') if mode in modes), None)
            if not kind: continue
            context = row.get('context_length')
            if not isinstance(context, int) or not 0 < context < 2**53: context = None
            prices = row['pricing']
            models[model] = dict(id=model, name=name, kind={'text':'chat','audio':'speech'}.get(kind, kind),
                                 context=context, input_usd_million=rate(prices.get('prompt')), output_usd_million=rate(prices.get('completion')))
        except (KeyError, TypeError, ValueError, InvalidOperation):
            continue
    if not models: raise ValueError('no valid model metadata')
    return dict(version=1, observed_at=datetime.now(timezone.utc).isoformat(timespec='seconds'), models=list(models.values()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    conn = HTTPSConnection('openrouter.ai', timeout=15)
    try:
        conn.request('GET', '/api/v1/models', headers={'Accept':'application/json'})
        with conn.getresponse() as resp:
            if resp.status != 200: raise RuntimeError('catalog unavailable')
            data = resp.read(MAX_BYTES + 1)
    finally: conn.close()
    if len(data) > MAX_BYTES: raise ValueError('catalog too large')
    document = catalog(data)
    with tempfile.NamedTemporaryFile('w', dir=args.output.parent, delete=False) as handle:
        temp = Path(handle.name)
        try:
            json.dump(document, handle, separators=(',', ':'), allow_nan=False)
            handle.write('\n'); handle.flush(); os.fchmod(handle.fileno(), 0o644)
            os.replace(temp, args.output)
        finally: temp.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
