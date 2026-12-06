#!/usr/bin/python3 -B
"""GNOME catalog and private sessions for the NograOS unsigned market buyer."""
from http.client import HTTPException
import argparse
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import threading
import time

import economic_mission
from market_hosted import QUOTE_URLS, read_hosted_offers
from market_sellers import NETWORKS, read_public_directory

LIB = Path(__file__).resolve().parent
ORIGIN = 'https://nograos.com'
SELLER_REFRESH_SECONDS = 30


def list_offers(argv):
    parser = argparse.ArgumentParser(prog='nogra-market offers', description='List available Mainnet inference offers as JSON.')
    parser.add_argument('--max-tinybar', type=int, help='Maximum model price in tinybar, excluding the wallet network fee.')
    limit = parser.parse_args(argv).max_tinybar
    if limit is not None and not 0 <= limit <= 2**63 - 1:
        parser.error('the price ceiling must be between 0 and 9223372036854775807 tinybar')
    try:
        offers = read_hosted_offers()
    except (OSError, ValueError, HTTPException):
        print('Could not verify the current Mainnet inference offers.', file=sys.stderr)
        return 1
    models = []
    for offer in sorted(offers, key=lambda row: (row.tinybar, row.model)):
        if limit is not None and offer.tinybar > limit:
            continue
        channel = 'hedera_native_transfer' if offer.fee_payer is None else 'x402'
        models.append({
            'model': offer.model, 'amount_atomic': str(offer.tinybar),
            'price_valid_until_unix_s': offer.expires, 'recipient': offer.recipient,
            'payment_channel': channel, 'fee_payer': offer.fee_payer, 'quote_url': QUOTE_URLS[channel],
            'max_prompt_bytes': offer.max_bytes, 'max_output_tokens': offer.max_tokens,
        })
    print(json.dumps({'network': 'hedera:mainnet', 'asset': '0.0.0', 'unit': 'tinybar', 'models': models}))
    return 0


def state_directory():
    base = Path(os.environ.get('XDG_STATE_HOME', ''))
    if not base.is_absolute():
        base = Path.home() / '.local/state'
    root = base / 'nograos/market-orders'
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('The market session directory must be private to your account.')
    return root


def prepare(question, text, budget, seconds):
    if not question.strip() or len(question.encode()) > 512 or not text.strip() or len(text.encode()) > 8192:
        raise ValueError('Enter a question (up to 512 UTF-8 bytes) and document text (up to 8192 bytes).')
    if not budget.isascii() or not budget.isdecimal() or budget.startswith('0') or len(budget) > 19 or int(budget) > 2**63 - 1:
        raise ValueError('Enter a positive whole-number ceiling in tinybar.')
    if not 1 <= seconds <= 86400:
        raise ValueError('The delivery window must be between 1 and 86400 seconds.')
    job = Path(tempfile.mkdtemp(prefix='order-', dir=state_directory()))
    order = {'version': 1, 'network': 'hedera:mainnet', 'asset': '0.0.0', 'max_amount_atomic': budget,
             'delivery_window_secs': seconds, 'question': question, 'documents': [{'id': 'document', 'text': text}]}
    with os.fdopen(os.open(job/'order.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
        json.dump(order, stream, ensure_ascii=False)
    return job


def inquire(job, origin=ORIGIN):
    # The shared client creates the order ID and the 0600 per-order bearer before contacting the gateway.
    proc = subprocess.run(['node', LIB/'market-buyer.mjs', 'inquire', origin, job/'order.json', job/'session.json'],
                          capture_output=True, timeout=30)
    if not proc.stdout:
        raise ValueError('Could not contact the market or verify its reply. You can retry the saved request.')
    return json.loads(proc.stdout)


def description(reply):
    quote = reply.get('quote')
    status = reply.get('status')
    if not quote:
        if reply.get('http_status') == 429:
            return 'Quote rate limit reached. Retry this request in one minute.'
        return 'No verified price was received. Retry the saved request.'
    price = int(quote['amount_atomic'])
    hbar = f'{price // 100_000_000}.{price % 100_000_000:08d}'
    header = f"Order {quote['order_id']}\nPrice: {price:,} tinybar ({hbar} HBAR)."
    if status == 'payment_required':
        detail = 'Worker capacity confirmed by an unsigned 402 challenge. No payment or inference was performed.'
    elif reply.get('error') == 'capacity_conflict':
        detail = 'Worker capacity is unavailable or still being checked. Retry before this quote expires.'
    elif status in ('quote_rejected', 'over_budget'):
        detail = 'The order was rejected. Check your ceiling and delivery window before starting a new quote.'
    elif status == 'quote_expired':
        detail = 'The quote has expired. Start a new quote for fresh terms.'
    else:
        detail = 'The quote was received. Capacity could not be verified.'
    return header + '\n' + detail


def create_window():
    import gi
    gi.require_version('Gtk', '3.0')
    from gi.repository import Gio, GLib, Gtk, Pango

    from native_style import brand_mark, style_window, styled

    services = json.loads((LIB/'market-services.json').read_text())['services']
    window = Gtk.Window(title='NograOS Inference Market')
    window.set_default_size(892, 690)
    Gtk.Settings.get_default().set_property('gtk-application-prefer-dark-theme', True)
    style_window(window, Gtk)
    scroll = Gtk.ScrolledWindow()
    scroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
    winbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=18)
    scroll.add(winbox)
    window.add(scroll)

    def label(parent, text, *classes):
        widget = styled(Gtk.Label(label=text, xalign=0, wrap=True), *classes)
        widget.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR)
        parent.pack_start(widget, False, False, 0)
        return widget

    def panel():
        box = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=7), 'nogra-panel')
        installed.pack_start(box, False, False, 0)
        return box

    def field(parent, title, widget):
        label(parent, title)
        widget.get_accessible().set_name(title)
        parent.pack_start(widget, False, False, 0)

    def editor(parent, title, height):
        label(parent, title)
        view = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, left_margin=8, right_margin=8,
                            top_margin=6, bottom_margin=6)
        view.get_accessible().set_name(title)
        area = Gtk.ScrolledWindow(shadow_type=Gtk.ShadowType.IN)
        area.set_min_content_height(height)
        area.add(view)
        parent.pack_start(area, False, False, 0)
        return view

    heading = Gtk.Box(spacing=10)
    heading.pack_start(brand_mark(Gtk, 36), False, False, 0)
    label(heading, 'Marketplace', 'nogra-heading')
    winbox.pack_start(heading, False, False, 0)
    tabs = Gtk.Notebook()
    winbox.pack_start(tabs, True, True, 0)
    installed = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=12), 'nogra-tab-content')
    directory = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=12), 'nogra-tab-content')
    tabs.append_page(installed, Gtk.Label(label='Local services'))
    tabs.append_page(directory, Gtk.Label(label='Network sellers'))

    hosted = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=12), 'nogra-tab-content')
    hosted_page = tabs.append_page(hosted, Gtk.Label(label='Hosted inference'))
    hosted_header = Gtk.Box(spacing=8)
    hosted.pack_start(hosted_header, False, False, 0)
    label(hosted_header, 'NograOS hosted inference', 'nogra-section-title')
    hosted_refresh = Gtk.Button(label='Refresh offers')
    hosted_header.pack_end(hosted_refresh, False, False, 0)
    label(hosted, 'Hedera Mainnet · Hosted prompts may be processed by external inference services.', 'nogra-muted')
    hosted_status = label(hosted, '', 'nogra-muted')
    hosted_status.get_accessible().set_name('Hosted inference status')
    hosted_cards = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
    hosted.pack_start(hosted_cards, False, False, 0)
    guide = Gtk.LinkButton.new_with_label(ORIGIN + '/?view=market&catalog=buyers', 'Open web buyer guide')
    guide.set_halign(Gtk.Align.START)
    hosted.pack_start(guide, False, False, 0)

    catalog = panel()
    head = Gtk.Box(spacing=8)
    catalog.pack_start(head, False, False, 0)
    label(head, 'Installed services', 'nogra-section-title')
    local = Gtk.Button(label='Open local Agent Terminal')
    head.pack_end(local, False, False, 0)
    picker = Gtk.FlowBox(selection_mode=Gtk.SelectionMode.NONE, homogeneous=True, column_spacing=8,
                         row_spacing=8, min_children_per_line=1, max_children_per_line=3)
    picker.get_accessible().set_name('Installed services')
    catalog.pack_start(picker, False, False, 0)
    names = {
        'evidence-extraction': ('Evidence extraction', 'text-x-generic-symbolic', 'Quote pilot'),
        'csv-to-records': ('CSV to records', 'view-grid-symbolic', 'Local tool'),
        'text-inference': ('Text inference', 'applications-science-symbolic', 'Local model'),
    }
    cards = {}
    group = None
    for service in services:
        key = service['id']
        title, icon, mode = names.get(key, (key, 'application-x-executable-symbolic', 'Installed service'))
        card = styled(Gtk.RadioButton.new_from_widget(group), 'nogra-service-card')
        card.set_mode(False)
        card.set_size_request(154, -1)
        card.get_accessible().set_name(key)
        cards[key] = card
        group = card
        content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        pictogram = styled(Gtk.Image.new_from_icon_name(icon, Gtk.IconSize.DND), 'nogra-fact-icon')
        pictogram.set_halign(Gtk.Align.START)
        content.pack_start(pictogram, False, False, 0)
        label(content, title, 'nogra-section-title')
        label(content, mode, 'nogra-muted')
        card.add(content)
        picker.add(card)
        card.get_parent().set_can_focus(False)
    details = label(catalog, '', 'nogra-muted')

    form = panel()
    label(form, 'Mainnet quote pilot', 'nogra-section-title')
    label(form, 'Requesting a price sends your question and document to nograos.com. A private copy is saved under your account for retries. Signed payments are disabled.',
          'nogra-muted')
    question = Gtk.Entry()
    field(form, 'Question', question)
    document = editor(form, 'Document text', 78)

    terms = Gtk.Grid(column_spacing=12, column_homogeneous=True)
    form.pack_start(terms, False, False, 0)
    price_field = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
    window_field = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
    terms.attach(price_field, 0, 0, 1, 1)
    terms.attach(window_field, 1, 0, 1, 1)
    budget = Gtk.Entry(text='10000')
    field(price_field, 'Maximum price in tinybar', budget)
    label(price_field, '100,000,000 tinybar = 1 HBAR', 'nogra-muted')
    seconds = Gtk.SpinButton.new_with_range(1, 86400, 1)
    seconds.set_value(40)
    field(window_field, 'Delivery window in seconds', seconds)

    actions = Gtk.Box(spacing=8, margin_top=3)
    form.pack_start(actions, False, False, 0)
    submit = styled(Gtk.Button(label='Request price'), 'nogra-primary')
    actions.pack_start(submit, False, False, 0)
    resume = Gtk.Button(label='Retry last saved request')
    actions.pack_start(resume, False, False, 0)

    inference = panel()
    label(inference, 'Economic mission', 'nogra-section-title')
    label(inference, 'Runs on this device when the measured model has room. You can authorize an unsigned quote if local capacity is unavailable.',
          'nogra-muted')
    browse_hosted = Gtk.Button(label='Browse hosted inference')
    browse_hosted.set_halign(Gtk.Align.START)
    browse_hosted.connect('clicked', lambda _button: tabs.set_current_page(hosted_page))
    inference.pack_start(browse_hosted, False, False, 0)
    prompt = editor(inference, 'Mission prompt', 92)
    input_budget = label(inference, '0 / 8192 UTF-8 bytes', 'nogra-muted')
    prompt.get_buffer().connect('changed', lambda buffer: input_budget.set_text(
        f'{len(buffer.get_text(*buffer.get_bounds(), False).encode())} / 8192 UTF-8 bytes'))
    tokens = Gtk.SpinButton.new_with_range(1, 256, 1)
    tokens.set_value(32)
    field(inference, 'Maximum output tokens', tokens)
    allow_quote = Gtk.CheckButton(label='Share this prompt with nograos.com for an unsigned supplier quote')
    inference.pack_start(allow_quote, False, False, 0)
    quote_budget = Gtk.Entry(text='16000')
    field(inference, 'Supplier quote ceiling in tinybar', quote_budget)
    quote_seconds = Gtk.SpinButton.new_with_range(60, 120, 1)
    quote_seconds.set_value(60)
    field(inference, 'Supplier quote window in seconds', quote_seconds)
    route_actions = Gtk.Box(spacing=8)
    execute = styled(Gtk.Button(label='Run mission'), 'nogra-primary')
    retry_mission = Gtk.Button(label='Retry last mission')
    route_actions.pack_start(execute, False, False, 0)
    route_actions.pack_start(retry_mission, False, False, 0)
    inference.pack_start(route_actions, False, False, 0)

    status = label(installed, '')
    status.set_selectable(True)
    busy = False
    closed = False

    hosted_busy = False
    hosted_timer = None
    hosted_expiry_timer = None
    hosted_offers = None

    def render_offers():
        nonlocal hosted_expiry_timer
        if hosted_expiry_timer is not None:
            GLib.source_remove(hosted_expiry_timer)
            hosted_expiry_timer = None
        for card in hosted_cards.get_children():
            card.destroy()
        now = time.time()
        current = [offer for offer in hosted_offers or () if now < offer.expires <= now + 900]
        for offer in current:
            card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4), 'nogra-panel')
            label(card, offer.model, 'nogra-section-title')
            label(card, f'{offer.hbar} HBAR per order · {offer.tinybar:,} tinybar')
            label(card, f'Recipient {offer.recipient}').set_selectable(True)
            fees = f'x402 · Network fee payer {offer.fee_payer}' if offer.fee_payer else 'Native HBAR transfer · Buyer pays network fee'
            label(card, fees, 'nogra-muted')
            deadline = time.strftime('%H:%M:%S UTC', time.gmtime(offer.expires))
            label(card, f'Up to {offer.max_bytes:,} prompt bytes · {offer.max_tokens} output tokens · Price valid until {deadline}', 'nogra-muted')
            hosted_cards.pack_start(card, False, False, 0)
        hosted_cards.show_all()
        if current:
            hosted_status.set_text('Available for a Mainnet quote')
            nearest = min(offer.expires for offer in current)
            hosted_expiry_timer = GLib.timeout_add(max(1, int((nearest - now) * 1000) + 1), expire_offers)
        elif hosted_offers is None:
            hosted_status.set_text('Could not verify hosted offers. Refresh to try again.')
        else:
            hosted_status.set_text('No hosted inference offers currently available.')

    def expire_offers():
        nonlocal hosted_expiry_timer
        hosted_expiry_timer = None
        render_offers()
        return GLib.SOURCE_REMOVE

    def load_offers():
        nonlocal hosted_busy
        if hosted_busy:
            return GLib.SOURCE_CONTINUE
        hosted_busy = True
        hosted_refresh.set_sensitive(False)
        if hosted_offers is None:
            hosted_status.set_text('Checking hosted offers…')

        def finish(offers):
            nonlocal hosted_busy, hosted_offers
            hosted_busy = False
            if not closed:
                hosted_offers = offers
                hosted_refresh.set_sensitive(True)
                if hosted.get_mapped():
                    render_offers()
            return GLib.SOURCE_REMOVE

        def worker():
            try:
                offers = read_hosted_offers()
            except (OSError, ValueError, RecursionError, HTTPException):
                offers = None
            GLib.idle_add(finish, offers)

        threading.Thread(target=worker, daemon=True).start()
        return GLib.SOURCE_CONTINUE

    def start_hosted(_widget):
        nonlocal hosted_timer
        render_offers()
        load_offers()
        hosted_timer = GLib.timeout_add_seconds(SELLER_REFRESH_SECONDS, load_offers)

    def stop_hosted(_widget):
        nonlocal hosted_timer, hosted_expiry_timer
        for source in (hosted_timer, hosted_expiry_timer):
            if source is not None:
                GLib.source_remove(source)
        hosted_timer = hosted_expiry_timer = None

    hosted.connect('map', start_hosted)
    hosted.connect('unmap', stop_hosted)
    hosted_refresh.connect('clicked', lambda _button: load_offers())

    directory_header = Gtk.Box(spacing=8)
    directory.pack_start(directory_header, False, False, 0)
    label(directory_header, 'Seller directory', 'nogra-section-title')
    seller_refresh = Gtk.Button(label='Refresh listings')
    seller_next = Gtk.Button(label='Next page')
    seller_next.set_sensitive(False)
    directory_header.pack_end(seller_next, False, False, 0)
    directory_header.pack_end(seller_refresh, False, False, 0)
    seller_status = label(directory, '', 'nogra-muted')
    seller_status.get_accessible().set_name('Seller directory status')
    seller_cards = Gtk.FlowBox(selection_mode=Gtk.SelectionMode.NONE, homogeneous=True, column_spacing=8,
                               row_spacing=8, min_children_per_line=1, max_children_per_line=2)
    seller_cards.get_accessible().set_name('Published seller listings')
    directory.pack_start(seller_cards, False, False, 0)
    seller_cursor = None
    seller_after = None
    seller_listings = None
    seller_timer = None
    seller_busy = False
    seller_page = 0

    def render_sellers(listings):
        for card in seller_cards.get_children():
            seller_cards.remove(card)
        for listing in listings:
            card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6), 'nogra-panel')
            label(card, listing.name, 'nogra-section-title')
            label(card, listing.description)
            label(card, f'{listing.service_id} · Revision {listing.revision} · {listing.capability}', 'nogra-muted')
            seller_name = label(card, f'Seller {listing.seller_id[:18]}…{listing.seller_id[-6:]}', 'nogra-muted')
            seller_name.set_tooltip_text(listing.seller_id)
            label(card, f'{int(listing.price_tinybar):,} tinybar · {NETWORKS[listing.network]}', 'nogra-muted')
            label(card, 'Seller signature checked · Pending review', 'nogra-caption')
            seller_cards.add(card)
            card.get_parent().set_can_focus(False)
        seller_cards.show_all()

    def load_sellers(after, page_number):
        nonlocal seller_busy
        if seller_busy:
            return
        seller_busy = True
        seller_refresh.set_sensitive(False)
        seller_next.set_sensitive(False)
        if seller_listings is None:
            seller_status.set_text('Reading the public seller directory…')

        def finish(page):
            nonlocal seller_busy, seller_listings, seller_cursor, seller_after, seller_page
            seller_busy = False
            if closed:
                return False
            seller_refresh.set_sensitive(True)
            if page is None:
                seller_status.set_text(f'Could not refresh the directory. Showing page {seller_page}.' if seller_listings is not None
                                       else 'Seller directory unavailable. Local services are available.')
            else:
                seller_after = after
                seller_cursor = page.next_after
                seller_page = page_number
                if page.listings != seller_listings:
                    render_sellers(page.listings)
                    seller_listings = page.listings
                seller_status.set_text(f'Page {seller_page} · {len(page.listings)} listings · Checkout unavailable'
                                       if page.listings else ('No seller listings published yet.' if seller_page == 1
                                                              else f'Page {seller_page} · No listings on this page.'))
            seller_next.set_sensitive(seller_cursor is not None)
            return False

        def worker():
            try:
                page = read_public_directory(after)
            except (OSError, ValueError, RecursionError):
                page = None
            GLib.idle_add(finish, page)

        threading.Thread(target=worker, daemon=True).start()

    def refresh_current_page():
        load_sellers(seller_after, seller_page or 1)
        return GLib.SOURCE_CONTINUE

    def start_refresh(_directory):
        nonlocal seller_timer
        refresh_current_page()
        seller_timer = GLib.timeout_add_seconds(SELLER_REFRESH_SECONDS, refresh_current_page)

    def stop_refresh(_directory):
        nonlocal seller_timer
        if seller_timer is not None:
            GLib.source_remove(seller_timer)
            seller_timer = None

    seller_refresh.connect('clicked', lambda _button: load_sellers(None, 1))
    seller_next.connect('clicked', lambda _button: load_sellers(seller_cursor, seller_page + 1))
    directory.connect('map', start_refresh)
    directory.connect('unmap', stop_refresh)

    root = state_directory()
    last_mission = economic_mission.latest(root)
    last = max((p for p in root.glob('order-*') if (p/'order.json').is_file() and not p.is_symlink()),
               key=lambda p: p.stat().st_mtime, default=None)
    resume.set_sensitive(last is not None)
    retry_mission.set_sensitive(last_mission is not None)

    def selected(card, service):
        if not card.get_active():
            return
        terms = service.get('public_quote') or {}
        can_quote = (service['id'] == 'evidence-extraction' and terms.get('mode') == 'quote-only'
                     and terms.get('url') == ORIGIN + '/api/quotes')
        details.set_text(service['description'] + ('\nLocal requirements: ' + ', '.join(service['local_requirements'])))
        form.set_visible(can_quote)
        inference.set_visible(service['id'] == 'text-inference')
        status.set_text('' if can_quote or service['id'] == 'text-inference' else 'This service has no public quote or checkout.')

    def run(_button, retry=False):
        nonlocal last, busy
        if busy:
            return
        try:
            if not retry:
                buf = document.get_buffer()
                last = prepare(question.get_text(), buf.get_text(*buf.get_bounds(), False), budget.get_text(), seconds.get_value_as_int())
            if last is None:
                return
        except (ValueError, OSError) as exc:
            status.set_text(str(exc))
            return
        job = last
        background('Requesting a price and checking worker capacity…', lambda: description(inquire(job)),
                   'Could not verify the gateway response. You can retry the saved request.')

    def run_mission(_button, retry=False):
        if busy or (retry and last_mission is None):
            return
        buf = prompt.get_buffer()
        goal = None if retry else buf.get_text(*buf.get_bounds(), False)
        limit, ceiling, window_secs = tokens.get_value_as_int(), quote_budget.get_text(), quote_seconds.get_value_as_int()
        consent = allow_quote.get_active()
        allow_quote.set_active(False)
        approved_request = None
        if not retry:
            try:
                economic_mission.request(goal, limit, ceiling, window_secs)
            except ValueError as exc:
                status.set_text(str(exc))
                return
        mid = last_mission if retry else None
        if retry and consent:
            try:
                approved_request = economic_mission.quote_preview(root, mid)
            except (OSError, ValueError, KeyError, TypeError):
                status.set_text('Could not read the prompt and terms for this saved mission.')
                return
            dialog = Gtk.MessageDialog(transient_for=window, modal=True, destroy_with_parent=True,
                                       buttons=Gtk.ButtonsType.OK_CANCEL, text='Share this saved prompt for a quote?')
            dialog.set_default_response(Gtk.ResponseType.CANCEL)
            dialog.format_secondary_text(approved_request['prompt'])
            accepted = dialog.run() == Gtk.ResponseType.OK
            dialog.destroy()
            if not accepted:
                return

        def action():
            state = economic_mission.run(root, inquire, goal=goal, mid=mid, limit=limit, budget=ceiling,
                                         seconds=window_secs, allow_quote=consent, approved_request=approved_request)
            return economic_mission.summary(state)

        background('Selecting a route for this mission…', action, 'The economic mission is unavailable. Try the saved mission again.')

    def background(pending, action, error):
        nonlocal busy
        if busy:
            return
        busy = True
        form.set_sensitive(False)
        inference.set_sensitive(False)
        picker.set_sensitive(False)
        status.set_text(pending)

        def complete(message):
            nonlocal busy, last_mission
            busy = False
            if closed:
                return False
            status.set_text(message)
            form.set_sensitive(True)
            inference.set_sensitive(True)
            picker.set_sensitive(True)
            resume.set_sensitive(last is not None)
            last_mission = economic_mission.latest(root)
            retry_mission.set_sensitive(last_mission is not None)
            return False

        def work():
            try:
                message = action()
            except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
                message = error
            GLib.idle_add(complete, message)
        threading.Thread(target=work, daemon=True).start()

    def open_agent(_):
        app = Gio.DesktopAppInfo.new('nogra-agent-terminal.desktop')
        if app is None:
            status.set_text('The local Agent Terminal is not installed for this session.')
            return
        try:
            app.launch([], None)
        except GLib.Error:
            status.set_text('Could not open the local Agent Terminal.')

    def mark_closed(_window):
        nonlocal closed
        closed = True

    execute.connect('clicked', run_mission)
    retry_mission.connect('clicked', run_mission, True)
    submit.connect('clicked', run)
    resume.connect('clicked', run, True)
    local.connect('clicked', open_agent)
    for service in services:
        cards[service['id']].connect('toggled', selected, service)
    window.connect('destroy', mark_closed)
    window.show_all()
    if services:
        default = next((service for service in services if service['id'] == 'evidence-extraction'), services[0])
        card = cards[default['id']]
        card.set_active(True)
        selected(card, default)
    else:
        form.hide()
        inference.hide()
        status.set_text('No installed services.')
    return window


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1:2] == ['offers']:
        sys.exit(list_offers(sys.argv[2:]))
    if sys.argv[1:2] == ['mission']:
        sys.exit(economic_mission.cli(state_directory(), inquire, sys.argv[2:]))
    from gi.repository import GLib
    import gi
    gi.require_version('Gtk', '3.0')
    from gi.repository import Gtk
    GLib.set_prgname('nogra-market')
    app = create_window()
    app.connect('destroy', Gtk.main_quit)
    Gtk.main()
