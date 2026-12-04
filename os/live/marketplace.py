#!/usr/bin/python3 -B
"""GNOME catalog and private sessions for the NograOS unsigned market buyer."""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import threading

LIB = Path(__file__).resolve().parent
ORIGIN = 'https://nograos.com'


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


def generate(prompt, limit):
    if not prompt.strip() or len(prompt.encode('utf-8')) > 8192:
        return 'Enter a prompt of up to 8192 UTF-8 bytes.'
    request = {'model': 'nogra-local', 'prompt': prompt, 'max_output_tokens': limit}
    proc = subprocess.run([sys.executable, '-B', LIB/'text_inference.py'], input=json.dumps(request).encode(),
                          capture_output=True, timeout=65)
    if proc.returncode:
        return 'Could not run this prompt. Check the local model profile, available slot and context length.'
    result = json.loads(proc.stdout)
    usage = result['usage']
    return (f"{result['model_id']} · {result['elapsed_ms']} ms · {usage['prompt_tokens']} input / "
            f"{usage['completion_tokens']} output tokens · {result['finish_reason']}\n\n{result['text']}")


def create_window():
    import gi
    gi.require_version('Gtk', '3.0')
    from gi.repository import Gio, GLib, Gtk

    services = json.loads((LIB/'market-services.json').read_text())['services']
    window = Gtk.Window(title='NograOS Inference Market')
    window.set_default_size(580, 600)
    window.set_border_width(18)
    scroll = Gtk.ScrolledWindow()
    winbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=9)
    scroll.add(winbox)
    window.add(scroll)

    def label(parent, text):
        widget = Gtk.Label(label=text, xalign=0)
        widget.set_line_wrap(True)
        parent.pack_start(widget, False, False, 0)
        return widget

    label(winbox, 'Installed service catalog')
    selector = Gtk.ComboBoxText()
    for service in services:
        selector.append(service['id'], service['id'])
    winbox.pack_start(selector, False, False, 0)
    details = label(winbox, '')
    local = Gtk.Button(label='Open local Agent Terminal')
    winbox.pack_start(local, False, False, 0)
    form = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    winbox.pack_start(form, False, False, 0)
    label(form, 'Mainnet quote pilot · nograos.com')
    label(form, 'Requesting a price sends your question and document to the gateway. A private copy is saved under your account for retries. Signed payments are disabled.')
    label(form, 'Question')
    question = Gtk.Entry()
    form.pack_start(question, False, False, 0)
    label(form, 'Document text')
    document = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR)
    text_scroll = Gtk.ScrolledWindow()
    text_scroll.set_min_content_height(80)
    text_scroll.add(document)
    form.pack_start(text_scroll, True, True, 0)
    label(form, 'Maximum price in tinybar (100,000,000 tinybar = 1 HBAR)')
    budget = Gtk.Entry(text='10000')
    form.pack_start(budget, False, False, 0)
    label(form, 'Delivery window in seconds')
    seconds = Gtk.SpinButton.new_with_range(1, 86400, 1)
    seconds.set_value(40)
    form.pack_start(seconds, False, False, 0)
    submit = Gtk.Button(label='Request price')
    form.pack_start(submit, False, False, 0)
    resume = Gtk.Button(label='Retry last saved request')
    form.pack_start(resume, False, False, 0)
    inference = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    winbox.pack_start(inference, False, False, 0)
    label(inference, 'Local prompt · Qwen3.5-2B')
    label(inference, 'Your prompt runs on this device using its idle model slot.')
    prompt = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR)
    prompt_scroll = Gtk.ScrolledWindow()
    prompt_scroll.set_min_content_height(90)
    prompt_scroll.add(prompt)
    inference.pack_start(prompt_scroll, False, False, 0)
    label(inference, 'Maximum output tokens')
    tokens = Gtk.SpinButton.new_with_range(1, 256, 1)
    tokens.set_value(64)
    inference.pack_start(tokens, False, False, 0)
    execute = Gtk.Button(label='Run on this device')
    inference.pack_start(execute, False, False, 0)
    status = label(winbox, '')
    status.set_selectable(True)
    busy = False
    last = max((p for p in state_directory().glob('order-*') if (p/'order.json').is_file() and not p.is_symlink()),
               key=lambda p: p.stat().st_mtime, default=None)
    resume.set_sensitive(last is not None)

    def selected(*_):
        service = next(item for item in services if item['id'] == selector.get_active_id())
        terms = service.get('public_quote') or {}
        can_quote = (service['id'] == 'evidence-extraction' and terms.get('mode') == 'quote-only'
                     and terms.get('url') == ORIGIN + '/api/quotes')
        details.set_text(service['description'] + ('\nLocal requirements: ' + ', '.join(service['local_requirements'])))
        form.set_visible(can_quote)
        inference.set_visible(service['id'] == 'text-inference')
        status.set_text('' if can_quote else 'This service has no public quote or checkout.')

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

    def run_prompt(_):
        buf = prompt.get_buffer()
        text = buf.get_text(*buf.get_bounds(), False)
        limit = tokens.get_value_as_int()
        background('Generating text on this device…', lambda: generate(text, limit),
                   'Local inference did not complete. Check the local model and retry.')

    def background(pending, action, error):
        nonlocal busy
        if busy:
            return
        busy = True
        form.set_sensitive(False)
        inference.set_sensitive(False)
        selector.set_sensitive(False)
        status.set_text(pending)

        def complete(message):
            nonlocal busy
            busy = False
            status.set_text(message)
            form.set_sensitive(True)
            inference.set_sensitive(True)
            selector.set_sensitive(True)
            resume.set_sensitive(last is not None)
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

    execute.connect('clicked', run_prompt)
    submit.connect('clicked', run)
    resume.connect('clicked', run, True)
    local.connect('clicked', open_agent)
    selector.connect('changed', selected)
    window.show_all()
    selector.set_active_id('evidence-extraction')
    return window


if __name__ == '__main__':
    from gi.repository import GLib
    import gi
    gi.require_version('Gtk', '3.0')
    from gi.repository import Gtk
    os.umask(0o077)
    GLib.set_prgname('nogra-market')
    app = create_window()
    app.connect('destroy', Gtk.main_quit)
    Gtk.main()
