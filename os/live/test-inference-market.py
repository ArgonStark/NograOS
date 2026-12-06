#!/usr/bin/env python3
"""Run the installed GTK market under a private display, using a local or public unsigned gateway."""
import argparse
import configparser
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from unittest.mock import patch


@contextmanager
def gateway_fixture():
    seen = []

    class Gateway(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            assert 'Payment-Signature' not in self.headers
            bearer = self.headers['Authorization']
            if self.path == '/api/quotes':
                order = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                assert order['question'] == 'When does the workshop open?' and order['documents'][0]['text'] == 'The workshop opens at noon.'
                seen.append((order['order_id'], bearer))
                code, payload = 200, {'order_id': order['order_id'], 'status': 'quoted', 'guard': {'decision': 'approved'},
                                     'quote': {'amount_atomic': '4200', 'deadline_unix_s': int(time.time()) + 40,
                                               'network': 'hedera:mainnet', 'asset': '0.0.0'}}
            else:
                assert self.path == '/api/orders/' + seen[-1][0] + '/payment' and bearer == seen[-1][1]
                code, payload = 409, {}
            data = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Nogra-Checkout-Mode', 'challenge-only')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers(); self.wfile.write(data)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Gateway)
    thread = threading.Thread(target=server.serve_forever); thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}', seen
    finally:
        server.shutdown(); thread.join(); server.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', type=Path)
    parser.add_argument('--live-quote', action='store_true', help='submit the synthetic workload once to the real quote-only gateway')
    parser.add_argument('--live-model', action='store_true', help='run one short private prompt on the pinned local model')
    args = parser.parse_args()
    from gi import require_version
    require_version('Gtk', '3.0')
    from gi.repository import Gtk
    entry = configparser.ConfigParser(); entry.read(args.stage/'usr/share/applications/nogra-market.desktop')
    assert entry['Desktop Entry']['Name'] == 'NograOS Inference Market' and not entry['Desktop Entry'].getboolean('Terminal')
    executable = args.stage/entry['Desktop Entry']['Exec'].lstrip('/')
    assert os.access(executable, os.X_OK)
    sys.path.insert(0, str(executable.resolve().parent))
    spec = importlib.util.spec_from_file_location('marketplace', executable.resolve()); module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    with tempfile.TemporaryDirectory() as state, patch.dict(os.environ, {'XDG_STATE_HOME': state}), gateway_fixture() as (origin, seen):
        if not args.live_quote:
            inquire = module.inquire
            module.inquire = lambda job: inquire(job, origin=origin)
        from market_sellers import SellerListing, SellerPage
        cursor = "1" * 64
        seller_reads = []
        revision = 1
        offline = False
        def read_catalog(after=None):
            seller_reads.append(after)
            if offline:
                raise OSError("fixture seller directory offline")
            listing = SellerListing(after or cursor, "ed25519:" + "2" * 64, "fixture-seller", revision,
                                    f"Demo listing {revision}", "Native signed listing fixture.", "inference",
                                    "http:json", "4200", "hedera:mainnet")
            return SellerPage((listing,), cursor if after is None else None)
        from market_hosted import BASE, parse_offers
        hosted_reads = []
        hosted_offline = False
        hosted_expiry = None
        hosted_available = True

        def read_offers():
            hosted_reads.append(True)
            if hosted_offline:
                raise OSError("fixture offers offline")
            terms = dict(model="lab/model-1", amount_atomic="1", recipient="0.0.123", fee_payer=None,
                         available=hosted_available, price_valid_until_unix_s=hosted_expiry,
                         max_prompt_bytes=2048, max_output_tokens=128)
            inactive = dict(terms, model="lab/no-rate", available=False, price_valid_until_unix_s=0)
            return parse_offers(dict(version=1, network="hedera:mainnet", asset="0.0.0", seller="NograOS",
                                     service_id="text-inference", prompt_processing="external",
                                     payment_channel="hedera_native_transfer", quote_url=BASE + "/direct/quotes",
                                     models=[inactive, terms]), int(time.time()))

        module.read_hosted_offers = read_offers
        module.read_public_directory = read_catalog
        module.SELLER_REFRESH_SECONDS = 1
        window = module.create_window()
        widgets = []

        def inspect(widget):
            widgets.append(widget)
            if isinstance(widget, Gtk.Container):
                for child in widget.get_children(): inspect(child)
        inspect(window)
        selector, = [w for w in widgets if isinstance(w, Gtk.FlowBox)
                     and w.get_accessible().get_name() == 'Installed services']
        cards = {w.get_accessible().get_name(): w for w in widgets if isinstance(w, Gtk.RadioButton)}
        assert {'evidence-extraction', 'csv-to-records', 'text-inference'} <= cards.keys()
        submit, = [w for w in widgets if isinstance(w, Gtk.Button) and w.get_label() == 'Request price']
        retry, = [w for w in widgets if isinstance(w, Gtk.Button) and w.get_label() == 'Retry last saved request']
        cards['csv-to-records'].clicked(); assert not submit.is_visible()
        cards['evidence-extraction'].clicked(); assert submit.is_visible()
        question, = [w for w in widgets if type(w) is Gtk.Entry and w.get_text() == '']
        question.set_text('When does the workshop open?')
        text, = [w for w in widgets if isinstance(w, Gtk.TextView) and w.is_visible()]
        text.get_buffer().set_text('The workshop opens at noon.')

        def click(button, prefix='Order buyer-'):
            button.clicked(); until = time.monotonic() + 68
            while not selector.get_sensitive() and time.monotonic() < until:
                while Gtk.events_pending(): Gtk.main_iteration_do(False)
                time.sleep(.02)
            status, = [w.get_text() for w in widgets if isinstance(w, Gtk.Label) and w.get_text().startswith(prefix)]
            return status
        status = click(submit)
        sessions = list(Path(state).rglob('session.json')); assert len(sessions) == 1
        session_file = sessions[0]; session = json.loads(session_file.read_text())
        assert len(session['bearer']) == 64 and session['bearer'] not in status and session['orderId'] in status
        assert session_file.stat().st_mode & 0o777 == 0o600 and session_file.parent.stat().st_mode & 0o777 == 0o700
        assert (session_file.parent/'order.json').stat().st_mode & 0o777 == 0o600
        if not args.live_quote:
            assert '4,200 tinybar (0.00004200 HBAR)' in status and 'capacity is unavailable' in status
            assert click(retry) == status and len(seen) == 2 and seen[0] == seen[1]
        print('GTK from installed desktop entry:', status, '\nPrivate session 0600; order 0600; directory 0700.')
        cards['text-inference'].clicked()
        assert not submit.is_visible() and not retry.is_visible()
        execute, = [w for w in widgets if isinstance(w, Gtk.Button) and w.get_label() == 'Run mission']
        assert execute.is_visible()
        prompt, = [w for w in widgets if isinstance(w, Gtk.TextView) and w.is_visible()]
        assert click(execute, 'Enter a prompt') and len(sessions) == 1
        if args.live_model:
            prompt.get_buffer().set_text('Reply with the single word READY.')
            limit, = [w for w in widgets if isinstance(w, Gtk.SpinButton)
                      and w.get_accessible().get_name() == 'Maximum output tokens']
            limit.set_value(16)
            result = click(execute, 'mission-')
            assert 'READY' in result and 'output tokens' in result
            print('GTK local model:', result)
        assert len(list(Path(state).rglob('session.json'))) == 1
        cards['csv-to-records'].clicked(); assert not execute.is_visible()
        assert seller_reads == []
        tabs, = [w for w in widgets if isinstance(w, Gtk.Notebook)]
        seller_status, = [w for w in widgets if w.get_accessible().get_name() == 'Seller directory status']

        def wait_until(check):
            until = time.monotonic() + 4
            while not check() and time.monotonic() < until:
                while Gtk.events_pending():
                    Gtk.main_iteration_do(False)
                time.sleep(.02)
            assert check(), (seller_status.get_text(), seller_reads)

        def has_label(text):
            widgets.clear()
            inspect(window)
            return any(isinstance(w, Gtk.Label) and w.get_text() == text for w in widgets)

        tabs.set_current_page(1)
        wait_until(lambda: seller_status.get_text().startswith('Page 1'))
        assert seller_reads == [None]
        assert has_label('Seller signature checked · Pending review')
        refresh, = [w for w in widgets if isinstance(w, Gtk.Button) and w.get_label() == 'Refresh listings']
        next_page, = [w for w in widgets if isinstance(w, Gtk.Button) and w.get_label() == 'Next page']
        next_page.clicked()
        wait_until(lambda: seller_status.get_text().startswith('Page 2'))
        revision = 2
        wait_until(lambda: has_label('Demo listing 2'))
        assert seller_reads[-2:] == [cursor, cursor] and seller_status.get_text().startswith('Page 2')
        tabs.set_current_page(0)
        hidden_reads = len(seller_reads)
        until = time.monotonic() + 2.2
        wait_until(lambda: time.monotonic() >= until)
        assert len(seller_reads) == hidden_reads
        revision = 3
        tabs.set_current_page(1)
        wait_until(lambda: has_label('Demo listing 3'))
        assert seller_reads[-1] == cursor and seller_status.get_text().startswith('Page 2')
        offline = True
        refresh.clicked()
        wait_until(lambda: seller_status.get_text().startswith('Could not refresh'))
        assert has_label('Demo listing 3') and not next_page.get_sensitive()
        offline = False
        refresh.clicked()
        wait_until(lambda: seller_status.get_text().startswith('Page 1'))
        assert seller_reads[-1] is None and next_page.get_sensitive()
        tabs.set_current_page(0)
        cards['evidence-extraction'].clicked()
        assert submit.is_visible()
        assert hosted_reads == []
        cards['text-inference'].clicked()
        browse, = [w for w in widgets if isinstance(w, Gtk.Button) and w.get_label() == 'Browse hosted inference']
        hosted_status, = [w for w in widgets if w.get_accessible().get_name() == 'Hosted inference status']
        hosted_refresh, = [w for w in widgets if isinstance(w, Gtk.Button) and w.get_label() == 'Refresh offers']
        guide, = [w for w in widgets if isinstance(w, Gtk.LinkButton)]
        assert guide.get_uri() == 'https://nograos.com/?view=market&catalog=buyers'
        hosted_expiry = int(time.time()) + 2
        module.SELLER_REFRESH_SECONDS = 30
        browse.clicked()
        wait_until(lambda: has_label('Available for a Mainnet quote'))
        assert has_label('0.00000001 HBAR per order · 1 tinybar') and has_label('Recipient 0.0.123')
        assert has_label('Native HBAR transfer · Buyer pays network fee') and not has_label('lab/no-rate')
        wait_until(lambda: hosted_status.get_text().startswith('No hosted inference offers'))
        assert not has_label('lab/model-1') and len(hosted_reads) == 1
        hosted_expiry = int(time.time()) + 90
        hosted_refresh.clicked()
        wait_until(lambda: has_label('lab/model-1'))
        hosted_available = False
        hosted_expiry = 0
        hosted_refresh.clicked()
        wait_until(lambda: hosted_status.get_text().startswith('No hosted inference offers'))
        assert not has_label('lab/model-1') and not has_label('lab/no-rate')
        hosted_available = True
        hosted_refresh.clicked()
        wait_until(lambda: hosted_status.get_text().startswith('Could not verify'))
        hosted_expiry = int(time.time()) + 90
        hosted_refresh.clicked()
        wait_until(lambda: has_label('lab/model-1'))
        hosted_offline = True
        hosted_refresh.clicked()
        wait_until(lambda: hosted_status.get_text().startswith('Could not verify'))
        assert not has_label('lab/model-1')
        tabs.set_current_page(0)
        assert browse.is_visible() and len(list(Path(state).rglob('session.json'))) == 1
        print('GTK hosted offers: native navigation, mixed and all-unavailable models, HBAR and fee terms, expiry, malformed and offline clearing.')
        window.destroy()


if __name__ == '__main__':
    main()
