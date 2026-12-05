"""Owner controls for the local and external collaboration lane."""

from threading import Thread

import external_review
from native_style import style_window, styled


def collaborator_window(parent, Gtk, GLib):
    dialog = Gtk.Window(title="NograOS External collaborators", transient_for=parent, destroy_with_parent=True)
    dialog.set_default_size(710, 650)
    style_window(dialog, Gtk)
    body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=16)
    dialog.add(body)

    def caption(text):
        label = Gtk.Label(label=text, xalign=0, wrap=True)
        body.pack_start(label, False, False, 0)
        return label

    def text_area(name, height, editable):
        view = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=editable, monospace=not editable)
        view.get_accessible().set_name(name)
        scroll = Gtk.ScrolledWindow()
        scroll.set_min_content_height(height)
        scroll.add(view)
        body.pack_start(scroll, True, True, 0)
        return view, view.get_buffer()

    heading = caption("External collaborators")
    styled(heading, "nogra-heading")
    profile = Gtk.Box(spacing=8)
    body.pack_start(profile, False, False, 0)
    provider = Gtk.ComboBoxText()
    for key, label in (("anthropic", "Anthropic Claude"), ("openai", "OpenAI API"),
                       ("openrouter", "OpenRouter"), ("a2a", "External A2A agent")):
        provider.append(key, label)
    provider.set_active_id("anthropic")
    provider.get_accessible().set_name("External provider")
    model = Gtk.Entry(placeholder_text="Provider model ID", max_length=512)
    model.get_accessible().set_name("Provider model ID or A2A endpoint")
    profile.pack_start(provider, False, False, 0)
    profile.pack_start(model, True, True, 0)
    save = Gtk.Button(label="Save provider")
    profile.pack_start(save, False, False, 0)
    limits = Gtk.Box(spacing=8)
    body.pack_start(limits, False, False, 0)

    def limit(name, minimum, maximum, initial):
        value = Gtk.SpinButton.new_with_range(minimum, maximum, 1)
        value.set_value(initial)
        value.get_accessible().set_name(name)
        limits.pack_start(Gtk.Label(label=name), False, False, 0)
        limits.pack_start(value, False, False, 0)
        return value

    input_cap = limit("Request bytes", 256, external_review.MAX_INPUT_CAP, 16384)
    output_cap = limit("Output tokens", 1, external_review.MAX_OUTPUT_CAP, 1024)

    caption("Mission brief. Enter the context you want the local model to use for this review.")
    brief_view, brief = text_area("Mission brief", 75, True)
    draft = Gtk.Button(label="Draft with local model")
    body.pack_start(draft, False, False, 0)

    caption("Review this payload before authorizing an external request.")
    _, result = text_area("Approved payload and collaboration results", 170, False)
    auth = Gtk.Box(spacing=8)
    body.pack_start(auth, False, False, 0)
    key = Gtk.Entry(placeholder_text="API key or leave blank for GNOME Keyring", visibility=False, max_length=2048,
                    input_purpose=Gtk.InputPurpose.PASSWORD)
    key.get_accessible().set_name("External provider API key")
    send = styled(Gtk.Button(label="Approve payload and request review"), "nogra-primary")
    send.set_sensitive(False)
    auth.pack_start(key, True, True, 0)
    auth.pack_start(send, False, False, 0)
    state = caption("Choose a provider and draft locally to preview the outbound text.")
    state.get_accessible().set_name("External collaboration status")
    current = None
    busy = False
    closed = False

    def set_busy(active):
        nonlocal busy
        busy = active
        for control in (provider, model, key, draft, save, brief_view, input_cap):
            control.set_sensitive(not active)
        output_cap.set_sensitive(not active and provider.get_active_id() != "a2a")
        send.set_sensitive(not active and current is not None)

    def job(operation, finish, failure):
        set_busy(True)

        def invoke():
            try:
                value = operation()
            except (OSError, ValueError):
                value = None

            def show():
                if not closed:
                    if value is None:
                        state.set_text(failure)
                    else:
                        finish(value)
                    set_busy(False)
                return GLib.SOURCE_REMOVE

            GLib.idle_add(show)

        Thread(target=invoke, daemon=True).start()

    def invalidate(_widget):
        nonlocal current
        current = None
        send.set_sensitive(False)

    def change_target(widget):
        invalidate(widget)
        apply_a2a = provider.get_active_id() == "a2a"
        model.set_placeholder_text("Reviewed public A2A HTTPS endpoint" if apply_a2a else "Provider model ID")
        key.set_no_show_all(apply_a2a)
        key.set_visible(not apply_a2a)
        output_cap.set_sensitive(not apply_a2a)
        key.set_text("")

    def chosen_config():
        return external_review.collaboration_config(provider.get_active_id(), model.get_text().strip(),
                                                     max_input_bytes=input_cap.get_value_as_int(),
                                                     max_output_tokens=output_cap.get_value_as_int())

    def save_provider(_button):
        try:
            external_review.save_config(chosen_config())
        except (OSError, ValueError):
            state.set_text("Enter a supported provider and model ID or public A2A endpoint.")
        else:
            state.set_text("Provider saved. The API key remains in GNOME Keyring or for this request only.")

    def prepare(_button):
        nonlocal current
        current = None
        try:
            config = chosen_config()
        except ValueError:
            state.set_text("Enter a supported provider and model ID or public A2A endpoint.")
            send.set_sensitive(False)
            return
        start, end = brief.get_bounds()
        text = brief.get_text(start, end, False)
        result.set_text("")
        state.set_text("Preparing the draft with your local model…")

        def show(value):
            nonlocal current
            current = value
            result.set_text(external_review.preview(value))
            state.set_text("Nothing has been sent yet. Review the text and destination before approving.")

        job(lambda: external_review.prepare(text, config), show,
            "The draft could not be prepared. Check the local model and provider settings.")

    def approve(_button):
        nonlocal current
        if current is None or busy:
            return
        checkpoint, current = current, None
        secret = key.get_text() if provider.get_active_id() != "a2a" else ""
        key.set_text("")
        state.set_text("Review request authorized. The local model will revise after it receives a critique.")

        def show(value):
            usage = value["usage"]
            tokens = (f" · {usage['input_tokens']} input / {usage['output_tokens']} output tokens"
                      if usage is not None else "")
            result.set_text(f"Mission {value['mission_id']} · {value['provider']}{tokens}\n\n"
                            f"Local proposal\n{value['local_draft']}\n\n"
                            f"External critique\n{value['external_review']}\n\n"
                            f"Local revision\n{value['revised']}")
            state.set_text("Review complete. Saved privately. Any market order or transaction needs separate approval.")

        job(lambda: external_review.complete(checkpoint, checkpoint.digest,
                                             get_key=lambda selected: secret or external_review.keyring_key(selected)), show,
            "Review could not finish. Check the saved draft before authorizing another request.")

    def close(_widget):
        nonlocal closed
        closed = True
        key.set_text("")

    provider.connect("changed", change_target)
    model.connect("changed", change_target)
    brief.connect("changed", invalidate)
    input_cap.connect("value-changed", invalidate)
    output_cap.connect("value-changed", invalidate)
    save.connect("clicked", save_provider)
    draft.connect("clicked", prepare)
    send.connect("clicked", approve)
    dialog.connect("destroy", close)
    try:
        config = external_review.load_config()
    except (OSError, ValueError):
        pass
    else:
        provider.set_active_id(config["provider"])
        model.set_text(config.get("endpoint") if config["provider"] == "a2a" else config["model"])
        input_cap.set_value(config["max_input_bytes"])
        output_cap.set_value(config["max_output_tokens"])
    change_target(provider)
    return dialog
