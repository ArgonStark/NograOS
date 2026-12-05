#!/usr/bin/env python3
"""Open and manage missions in the private NograOS desktop session."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
from pathlib import Path
import time

from mission_view_client import MissionController, SupervisorUnavailable, TimelineUnavailable, mission_id_valid


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def mission_summary(mission, observed_at):
    status = mission["status"]
    error = mission["error"]
    label = status.capitalize()
    notes = []
    if status == "cancelled":
        if error == "Mission deadline expired.":
            label = "Deadline expired"
        notes.append("Child capabilities are historical grants.")
    elif status in {"new", "running", "failed"} and observed_at >= mission["deadline"]:
        label = "Deadline passed"
        notes.append(f"Last recorded state: {status}. The supervisor records expiry on resume.")
    if error:
        notes.append(error)
    if not mission["agents"]:
        notes.append("No child agents recorded.")
    return label, " ".join(notes)


def result_text(agent):
    result = agent["result"]
    if result is None:
        return "No result recorded for this child."
    if isinstance(result, dict):
        if agent["capabilities"] == ["summary"] and all(isinstance(result.get(key), str) for key in ("summary", "evidence")):
            return f"{result['summary']}\n\nEvidence\n{result['evidence']}"
        available, total = result.get("available_bytes"), result.get("total_bytes")
        if (agent["capabilities"][0] in ("disk", "memory") and type(available) is int
                and type(total) is int and 0 <= available <= total):
            return f"Available  {available:,} bytes\nTotal  {total:,} bytes"
    return json.dumps(result, indent=2, ensure_ascii=False)


def timeline_text(events):
    if not events:
        return "No timeline events recorded for this mission."
    lines = []
    for event in events:
        line = f"{utc(event['at_unix_s'])}  {event['type'].replace('_', ' ').capitalize()}"
        if event["child_id"] is not None:
            line += f" · {event['child_id']} · {event['tool']}"
        if event["reason"] is not None:
            line += f" · {event['reason'].replace('_', ' ')}"
        lines.append(line)
    return "\n".join(lines)


def budget_text(stages):
    if not stages:
        return "No token measurements recorded for this mission."
    labels = {"mission_plan": "Planning", "summary": "Summary"}
    decisions = {"fits": "Within context", "exceeds": "Over context limit",
                 "unavailable": "Measurement unavailable", "unmeasured": "Unmeasured"}
    sections = []
    for row in stages:
        lines = [f"{labels[row['stage']]} · {decisions[row['decision']]}",
                 row["reason"].replace("_", " ").capitalize()]
        for field, title in (("prompt_tokens", "Input"), ("reserved_output_tokens", "Reserved output"),
                             ("completion_tokens", "Actual output"), ("context_tokens", "Context window")):
            value = row[field]
            if value is not None:
                lines.append(f"{title}  {value:,} tokens")
        sections.append("\n".join(lines))
    return "\n\n".join(sections)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mission-id", type=int, help="open the exact mission ID returned by nogra-shell")
    args = parser.parse_args(argv)
    if args.mission_id is not None and not mission_id_valid(args.mission_id):
        parser.error("invalid mission ID")
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gio, GLib, Gtk, Pango
    from model_memory_view import model_memory_window

    reader = MissionController()
    app = Gtk.Application(application_id="org.nograos.MissionViewer", flags=Gio.ApplicationFlags.NON_UNIQUE)

    def activate(application):
        if application.get_active_window():
            application.get_active_window().present()
            return
        window = Gtk.ApplicationWindow(application=application, title="NograOS Missions")
        window.set_default_size(910, 630)
        settings = Gtk.Settings.get_default()
        settings.set_property("gtk-application-prefer-dark-theme", True)
        settings.set_property("gtk-font-name", "Inter 11")
        layout = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=16)
        window.add(layout)

        def label(text="", wrap=False):
            return Gtk.Label(label=text, xalign=0, selectable=True, wrap=wrap)

        def scroll(widget, height=0):
            area = Gtk.ScrolledWindow()
            area.set_policy(Gtk.PolicyType.AUTOMATIC, Gtk.PolicyType.AUTOMATIC)
            if height:
                area.set_min_content_height(height)
            area.add(widget)
            return area

        def column(view, title, index, expand=False):
            cell = Gtk.CellRendererText(ellipsize=Pango.EllipsizeMode.END)
            tree_column = Gtk.TreeViewColumn(title, cell, text=index)
            tree_column.set_expand(expand)
            tree_column.set_resizable(True)
            view.append_column(tree_column)

        header = Gtk.Box(spacing=8)
        layout.pack_start(header, False, False, 0)
        mark = Path("/usr/share/nogra/mission-control/brand/nogra-mark.svg")
        if mark.is_file():
            from gi.repository import GdkPixbuf

            header.pack_start(Gtk.Image.new_from_pixbuf(GdkPixbuf.Pixbuf.new_from_file_at_scale(str(mark), 28, 28, True)),
                              False, False, 0)
        header.pack_start(label("NograOS · Private supervisor"), True, True, 0)
        for route, name in (("market", "Market"), ("wallet", "Wallet"), ("identity", "Identity")):
            header.pack_start(Gtk.LinkButton.new_with_label(f"https://nograos.com/?view={route}", name), False, False, 0)
        owner_info = Gtk.Button.new_with_label("Model & Memory")
        header.pack_start(owner_info, False, False, 0)
        owner_window = None

        def close_owner_info(_window):
            nonlocal owner_window
            owner_window = None

        def open_owner_info(_button):
            nonlocal owner_window
            if owner_window is None:
                owner_window = model_memory_window(window, Gtk, GLib)
                owner_window.connect("destroy", close_owner_info)
                owner_window.show_all()
            owner_window.present()

        owner_info.connect("clicked", open_owner_info)
        new = Gtk.Button.new_with_label("New mission")
        new.get_style_context().add_class("suggested-action")
        header.pack_start(new, False, False, 0)
        refresh = Gtk.Button.new_with_label("Refresh")
        header.pack_end(refresh, False, False, 0)
        notice = label(wrap=True)
        notice.get_accessible().set_name("Supervisor status")
        layout.pack_start(notice, False, False, 0)
        split = Gtk.Paned(orientation=Gtk.Orientation.HORIZONTAL, wide_handle=True)
        split.set_position(255)
        layout.pack_start(split, True, True, 0)

        missions = Gtk.ListStore(str, str, str)
        mission_view = Gtk.TreeView(model=missions, enable_search=False)
        mission_view.get_accessible().set_name("Saved missions")
        column(mission_view, "Mission", 0)
        column(mission_view, "Goal", 1, expand=True)
        column(mission_view, "State", 2)
        split.pack1(scroll(mission_view), resize=False, shrink=False)

        detail = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10, margin_start=10, margin_end=4)
        split.pack2(scroll(detail), resize=True, shrink=True)
        goal = label(wrap=True)
        goal.get_style_context().add_class("title-3")
        detail.pack_start(goal, False, False, 0)
        scope = label(wrap=True)
        detail.pack_start(scope, False, False, 0)
        controls = Gtk.Box(spacing=8)
        resume = Gtk.Button.new_with_label("Run / resume")
        cancel = Gtk.Button.new_with_label("Cancel mission")
        for button in (resume, cancel):
            controls.pack_start(button, False, False, 0)
        detail.pack_start(controls, False, False, 0)
        action_notice = label(wrap=True)
        detail.pack_start(action_notice, False, False, 0)
        tabs = Gtk.Notebook()
        detail.pack_start(tabs, True, True, 0)
        graph_page = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=8)
        tabs.append_page(graph_page, label("Agent graph"))
        graphs = Gtk.TreeStore(str, str, str, str)
        graph = Gtk.TreeView(model=graphs, enable_search=False)
        graph.get_accessible().set_name("Agent graph")
        for index, name in enumerate(("Node", "Role", "Capability", "State")):
            column(graph, name, index, expand=index == 1)
        graph_page.pack_start(scroll(graph, 140), True, True, 0)
        graph_note = label(wrap=True)
        graph_page.pack_start(graph_note, False, False, 0)
        graph_page.pack_start(label("Selected child result"), False, False, 0)
        result = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
        result.get_accessible().set_name("Selected child result")
        graph_page.pack_start(scroll(result, 115), True, True, 0)
        timeline_page = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=8)
        tabs.append_page(timeline_page, label("Timeline"))
        timeline = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
        timeline.get_accessible().set_name("Recorded mission timeline")
        timeline_page.pack_start(scroll(timeline, 150), True, True, 0)
        more = Gtk.Button.new_with_label("Load more events")
        timeline_page.pack_start(more, False, False, 0)
        budget = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
        budget.get_accessible().set_name("Recorded model token budget")
        tabs.append_page(scroll(budget, 150), label("Model tokens"))

        agents = {}
        closed = False
        request_id = 0
        executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mission-view")
        actions = ThreadPoolExecutor(max_workers=2, thread_name_prefix="mission-actions")
        pending_read = None
        current_id = None
        current = None
        running = set()
        cancelling = set()
        events = []
        cursor = 0
        more_events = False
        timeline_missing = False
        reading = False

        def update_actions():
            active = current is not None and current["status"] in {"new", "running", "failed"}
            resume.set_sensitive(active and current_id not in running and current_id not in cancelling)
            cancel.set_sensitive(active and current_id not in cancelling)
            more.set_sensitive(more_events and not reading)

        def reset_mission(message):
            nonlocal current, cursor, more_events, timeline_missing
            current = None
            window.set_title("NograOS Missions")
            cursor = 0
            more_events = False
            timeline_missing = False
            events.clear()
            timeline.get_buffer().set_text("")
            budget.get_buffer().set_text("")
            clear_detail(message)
            update_actions()

        def clear_detail(message):
            agents.clear()
            graphs.clear()
            goal.set_text(message)
            scope.set_text("")
            graph_note.set_text("")
            result.get_buffer().set_text("")

        def show_mission(mission):
            nonlocal current
            state, note = mission_summary(mission, time.time())
            model, row = graph.get_selection().get_selected()
            previous_child = model[row][0] if row is not None else None
            current = mission
            window.set_title(f"NograOS Missions · #{mission['mission_id']} · {state}")
            clear_detail(f"Mission #{mission['mission_id']} · {state}\n{mission['goal']}")
            allowed = ", ".join(mission["capabilities"]) or "None"
            external_data = "Allowed" if mission["external_data_allowed"] else "Disabled"
            scope.set_text(
                f"Created  {utc(mission['created_at'])}\n"
                f"Deadline  {utc(mission['deadline'])}\n"
                f"Mission capabilities  {allowed}\n"
                f"External data  {external_data}\n"
                f"External budget  {mission['external_budget_tinybar']} tinybar · "
                f"Spent  {mission['spent_tinybar']} tinybar"
            )
            parent = graphs.append(None, (str(mission["mission_id"]), "Supervisor", allowed, state))
            selected = None
            for child in mission["agents"]:
                agents[child["id"]] = child
                row = graphs.append(parent, (child["id"], child["role"], ", ".join(child["capabilities"]), child["status"]))
                if child["id"] == previous_child or selected is None:
                    selected = row
            graph.expand_all()
            if selected is not None:
                graph.get_selection().select_iter(selected)
            graph_note.set_text(note)
            model, row = mission_view.get_selection().get_selected()
            if row is not None and model[row][0] == str(current_id):
                model.set_value(row, 2, state)
            update_actions()

        def selected_child(selection):
            model, row = selection.get_selected()
            selected = agents.get(model[row][0]) if row is not None else None
            result.get_buffer().set_text(result_text(selected) if selected else "")

        def run_read(load, apply):
            nonlocal request_id, pending_read, reading
            request_id += 1
            current = request_id
            reading = True
            if pending_read is not None:
                pending_read.cancel()
            refresh.set_sensitive(False)
            notice.set_text("Reading the local supervisor…")

            def finish(value, error):
                nonlocal reading
                if closed or current != request_id:
                    return False
                reading = False
                refresh.set_sensitive(True)
                notice.set_text(error)
                if error:
                    reset_mission("Mission data unavailable")
                else:
                    apply(value)
                return False

            def read():
                try:
                    value, error = load(), ""
                except SupervisorUnavailable as exc:
                    value, error = None, str(exc)
                except (ValueError, KeyError, TypeError):
                    value, error = None, "The local supervisor did not return valid mission data."
                GLib.idle_add(finish, value, error)

            pending_read = executor.submit(read)

        def read_selected(_button=None):
            if current_id is None:
                return
            mission_id, after, no_timeline = current_id, cursor, timeline_missing

            def load():
                page = None
                error = ""
                missing = no_timeline
                try:
                    if not no_timeline:
                        page = reader.timeline(mission_id, after)
                except TimelineUnavailable as exc:
                    error, missing = str(exc), True
                except (SupervisorUnavailable, ValueError):
                    error = "Timeline data unavailable. Refresh to retry."
                mission = reader.get(mission_id)
                try:
                    token_report = budget_text(reader.budget(mission_id))
                except (SupervisorUnavailable, ValueError):
                    token_report = "Model token budget unavailable. Refresh to retry."
                return mission, page, error, missing, token_report

            def apply(value):
                nonlocal cursor, more_events, timeline_missing
                mission, page, error, timeline_missing, token_report = value
                show_mission(mission)
                budget.get_buffer().set_text(token_report)
                if page is not None:
                    events.extend(page["events"])
                    cursor = page["next_after"]
                    more_events = page["has_more"]
                    timeline.get_buffer().set_text(timeline_text(events))
                elif error:
                    timeline.get_buffer().set_text(error if not events else timeline_text(events) + "\n\n" + error)
                update_actions()

            run_read(load, apply)

        def select_mission(selection):
            nonlocal current_id
            model, row = selection.get_selected()
            if row is not None:
                current_id = int(model[row][0])
                reset_mission(f"Loading mission #{current_id}…")
                read_selected()

        def reload_missions(_button=None, *, target_id=None):
            nonlocal current_id
            previous = current_id if target_id is None else target_id
            current_id = None
            missions.clear()
            reset_mission("Select a mission")

            def load():
                found = reader.list()
                if previous is not None and all(mission["mission_id"] != previous for mission in found):
                    found.insert(0, reader.get(previous))
                return found

            def show_list(found):
                target = None
                observed_at = time.time()
                for mission in found:
                    mission_id = str(mission["mission_id"])
                    preview = " ".join(mission["goal"].split())
                    state, _note = mission_summary(mission, observed_at)
                    item = missions.append((mission_id, preview, state))
                    if target is None or mission["mission_id"] == previous:
                        target = item
                if target is not None:
                    mission_view.get_selection().select_iter(target)
                else:
                    clear_detail("No missions recorded")

            run_read(load, show_list)

        def run_action(task, message, done):
            action_notice.set_text(message)

            def finish(value, error):
                if not closed:
                    action_notice.set_text(error)
                    done(value)
                return False

            def work():
                try:
                    value, error = task(), ""
                except (OSError, SupervisorUnavailable, ValueError) as exc:
                    value, error = None, str(exc)
                GLib.idle_add(finish, value, error)

            actions.submit(work)

        def new_mission(_button):
            dialog = Gtk.Dialog(title="New local mission", transient_for=window, modal=True)
            dialog.add_buttons("Close", Gtk.ResponseType.CANCEL, "Create", Gtk.ResponseType.OK)
            content = dialog.get_content_area()
            content.set_spacing(8)
            content.set_margin_start(14)
            content.set_margin_end(14)
            heading = label("Goal")
            entry = Gtk.Entry(activates_default=True, width_chars=40)
            entry.get_accessible().set_name("Mission goal")
            content.pack_start(heading, False, False, 0)
            content.pack_start(entry, False, False, 0)
            content.pack_start(label("Grant only the tools for this mission"), False, False, 0)
            tools = {name: Gtk.CheckButton.new_with_label(title) for name, title in
                     (("disk", "Disk"), ("summary", "Document summary"), ("memory", "RAM"))}
            for check in tools.values():
                content.pack_start(check, False, False, 0)
            attachment = Gtk.FileChooserButton(title="Choose a UTF-8 document", action=Gtk.FileChooserAction.OPEN)
            content.pack_start(attachment, False, False, 0)

            def validate(_widget=None):
                needs_file = tools["summary"].get_active()
                attachment.set_sensitive(needs_file)
                dialog.set_response_sensitive(Gtk.ResponseType.OK, bool(entry.get_text().strip()) and
                                              (not needs_file or attachment.get_filename() is not None))

            entry.connect("changed", validate)
            tools["summary"].connect("toggled", validate)
            attachment.connect("file-set", validate)
            dialog.set_default_response(Gtk.ResponseType.OK)
            dialog.show_all()
            validate()
            response = dialog.run()
            goal_text = entry.get_text()
            grants = [tool for tool, check in tools.items() if check.get_active()]
            filename = attachment.get_filename()
            dialog.destroy()
            if response != Gtk.ResponseType.OK:
                return
            new.set_sensitive(False)

            def created(mission):
                new.set_sensitive(True)
                if mission is not None:
                    reload_missions(target_id=mission["mission_id"])

            run_action(lambda: reader.create(goal_text, grants, filename), "Creating the local mission…", created)

        def start_mission(_button):
            mission_id = current_id
            if mission_id is None or mission_id in running:
                return
            running.add(mission_id)
            update_actions()

            def finished(_mission):
                running.discard(mission_id)
                if current_id == mission_id:
                    read_selected()
                update_actions()

            run_action(lambda: reader.resume(mission_id), f"Running mission #{mission_id}…", finished)

        def cancel_mission(_button):
            mission_id = current_id
            if mission_id is None or mission_id in cancelling:
                return
            dialog = Gtk.MessageDialog(transient_for=window, modal=True, message_type=Gtk.MessageType.QUESTION,
                                       buttons=Gtk.ButtonsType.NONE, text=f"Cancel mission #{mission_id}?")
            dialog.format_secondary_text("The supervisor will stop further work and keep recorded results.")
            dialog.add_buttons("Keep mission", Gtk.ResponseType.NO, "Cancel mission", Gtk.ResponseType.YES)
            response = dialog.run()
            dialog.destroy()
            if response != Gtk.ResponseType.YES:
                return
            cancelling.add(mission_id)
            update_actions()

            def cancelled(_mission):
                cancelling.discard(mission_id)
                if current_id == mission_id:
                    read_selected()
                update_actions()

            run_action(lambda: reader.cancel(mission_id), f"Cancelling mission #{mission_id}…", cancelled)

        def poll():
            if closed:
                return False
            if not reading and current is not None and (current["status"] in {"new", "running"} or current_id in running):
                read_selected()
            return True

        def on_destroy(_window):
            nonlocal closed
            closed = True
            executor.shutdown(wait=False, cancel_futures=True)
            actions.shutdown(wait=False, cancel_futures=True)

        graph.get_selection().connect("changed", selected_child)
        mission_view.get_selection().connect("changed", select_mission)
        refresh.connect("clicked", reload_missions)
        new.connect("clicked", new_mission)
        resume.connect("clicked", start_mission)
        cancel.connect("clicked", cancel_mission)
        more.connect("clicked", read_selected)
        window.connect("destroy", on_destroy)
        window.show_all()
        reload_missions(target_id=args.mission_id)
        GLib.timeout_add_seconds(1, poll)

    app.connect("activate", activate)
    return app.run([])


if __name__ == "__main__":
    raise SystemExit(main())
