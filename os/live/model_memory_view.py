"""GTK view for the owner's model readiness and saved mission checkpoints."""
from datetime import datetime, timezone
from threading import Thread

from external_collaboration_view import collaborator_window
from mission_view_client import OwnerInformation, SupervisorUnavailable, memory_query
from model_context import MEASURED_CONTEXTS
from native_style import style_window, styled


def model_text(status):
    rejections = "".join(f"\n{item['context_tokens']:,} tokens · Prompt and reserve exceed this context"
                         for item in status.get("candidate_rejections", ()))
    if status["status"] == "unavailable":
        return "Model unavailable\n" + status["reason"].replace("_", " ").capitalize() + rejections
    benchmark = ""
    if all(type(status.get(key)) is int for key in ("near_context_prompt_tokens", "near_context_elapsed_ms")):
        benchmark = (f"\nAcer benchmark  {status['near_context_prompt_tokens']:,} prompt tokens in "
                     f"{status['near_context_elapsed_ms'] / 1000:.1f} seconds")
    return (
        f"Model ready · {status['model_id']}\n"
        f"Context  {status['context_tokens']:,} tokens\n"
        f"Prompt ceiling  {status['max_prompt_tokens']:,} tokens\n"
        f"Output reserve  {status['reserved_output_tokens']:,} tokens · Ready slots  {status['ready_slots']}"
        + benchmark + rejections
    )


def matches_text(matches):
    if not matches:
        return "No saved missions match this search."
    lines = []
    for match in matches:
        source = "Supervisor" if match["source"] == "supervisor" else "Agent Terminal"
        created = datetime.fromtimestamp(match["created_at"], timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        lines.append(f"{source} #{match['mission_id']}  ·  {match['status'].replace('_', ' ').capitalize()}  ·  {created}")
        lines.append(match["goal"])
        scope = match.get("memory_scope")
        if scope is not None:
            lines.append("Saved memory scope  " + ("Task-scoped" if scope == "task" else "Private"))
        checkpoint = match["checkpoint"]
        if checkpoint.get("last_event_seq") is not None:
            lines.append(f"Last recorded event  {checkpoint['last_event_seq']}")
        for child in checkpoint["children"]:
            state = child.get("state")
            lines.append(f"{child['tool']}  ·  {state.replace('_', ' ') if state else 'state unavailable'}")
        lines.append("")
    return "\n".join(lines).rstrip()


def model_memory_window(parent, Gtk, GLib):
    owner = OwnerInformation()
    window = Gtk.Window(title="NograOS Model & Memory", transient_for=parent, destroy_with_parent=True)
    window.set_default_size(620, 480)
    style_window(window, Gtk)
    layout = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=16)
    window.add(layout)
    layout.pack_start(styled(Gtk.Label(label="Model & Memory", xalign=0), "nogra-heading"), False, False, 0)
    model_card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8), "nogra-panel")
    layout.pack_start(model_card, False, False, 0)
    settings = Gtk.Box(spacing=8)
    profiles = Gtk.ComboBoxText()
    profiles.append("configured", "Owner setting")
    profiles.append("auto", "Auto")
    for context_tokens in MEASURED_CONTEXTS:
        profiles.append(str(context_tokens), f"{context_tokens:,} tokens")
    profiles.set_active_id("configured")
    profiles.get_accessible().set_name("Model context")
    settings.pack_start(profiles, False, False, 0)
    prompt_label = Gtk.Label(label="Prompt tokens")
    settings.pack_start(prompt_label, False, False, 0)
    prompt = Gtk.SpinButton.new_with_range(0, 131072, 1)
    prompt.get_accessible().set_name("Measured prompt tokens")
    settings.pack_start(prompt, False, False, 0)
    model_card.pack_start(settings, False, False, 0)
    check = Gtk.Button.new_with_label("Check model")
    check.set_halign(Gtk.Align.START)
    model_card.pack_start(check, False, False, 0)
    collaborators = Gtk.Button(label="External collaborators")
    collaborators.set_halign(Gtk.Align.START)
    model_card.pack_start(collaborators, False, False, 0)
    model = styled(Gtk.Label(label="Check local model readiness.", xalign=0, wrap=True, selectable=True), "nogra-muted")
    model.get_accessible().set_name("Local model readiness")
    model_card.pack_start(model, False, False, 0)

    controls = Gtk.Box(spacing=8)
    query = Gtk.SearchEntry(placeholder_text="Search owner mission goals")
    query.get_accessible().set_name("Search owner mission goals")
    controls.pack_start(query, True, True, 0)
    search = styled(Gtk.Button.new_with_label("Search"), "nogra-primary")
    controls.pack_start(search, False, False, 0)
    layout.pack_start(controls, False, False, 0)
    results = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
    results.set_top_margin(7)
    results.set_bottom_margin(7)
    results.get_accessible().set_name("Private memory search results")
    result_buffer = results.get_buffer()
    area = Gtk.ScrolledWindow()
    area.add(results)
    layout.pack_start(area, True, True, 0)
    closed = False

    def close(_window):
        nonlocal closed
        closed = True

    def read(button, show, operation, busy, unavailable):
        button.set_sensitive(False)
        show(busy)

        def finish(text):
            if not closed:
                show(text)
                button.set_sensitive(True)
            return GLib.SOURCE_REMOVE

        def work():
            try:
                text = operation()
            except (SupervisorUnavailable, ValueError):
                text = unavailable
            GLib.idle_add(finish, text)

        Thread(target=work, daemon=True).start()

    def check_model(_button):
        choice = profiles.get_active_id()
        context = None if choice == "configured" else choice
        tokens = prompt.get_value_as_int() or None
        read(check, model.set_text, lambda: model_text(owner.model_status(context=context, prompt_tokens=tokens)), "Checking model…",
             "Model status unavailable. Check the owner supervisor and try again.")

    def find(_widget):
        if not search.get_sensitive():
            return
        try:
            term = memory_query(query.get_text())
        except ValueError as exc:
            result_buffer.set_text(str(exc))
            return
        read(search, result_buffer.set_text, lambda: f"Search for {term}\n\n" + matches_text(owner.memory_search(term)),
             "Searching saved missions…", "Memory search unavailable. Check the owner supervisor and try again.")

    window.connect("destroy", close)
    collaborators.connect("clicked", lambda _button: collaborator_window(window, Gtk, GLib).show_all())
    check.connect("clicked", check_model)
    search.connect("clicked", find)
    query.connect("activate", find)
    return window
