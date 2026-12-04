#!/usr/bin/env python3
"""Native, read-only view of missions returned by the private supervisor."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import time

from mission_view_client import MissionReader, SupervisorUnavailable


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


def main():
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import GLib, Gtk, Pango

    reader = MissionReader()
    app = Gtk.Application(application_id="org.nograos.MissionViewer")

    def activate(application):
        if application.get_active_window():
            application.get_active_window().present()
            return
        window = Gtk.ApplicationWindow(application=application, title="NograOS Missions")
        window.set_default_size(910, 630)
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
        header.pack_start(label("Private supervisor · Read-only"), True, True, 0)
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
        detail.pack_start(label("Agent graph"), False, False, 0)
        graphs = Gtk.TreeStore(str, str, str, str)
        graph = Gtk.TreeView(model=graphs, enable_search=False)
        graph.get_accessible().set_name("Agent graph")
        for index, name in enumerate(("Node", "Role", "Capability", "State")):
            column(graph, name, index, expand=index == 1)
        detail.pack_start(scroll(graph, 140), True, True, 0)
        graph_note = label(wrap=True)
        detail.pack_start(graph_note, False, False, 0)
        detail.pack_start(label("Selected child result"), False, False, 0)
        result = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
        result.get_accessible().set_name("Selected child result")
        detail.pack_start(scroll(result, 115), True, True, 0)

        agents = {}
        closed = False
        request_id = 0
        executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mission-view")
        pending_read = None

        def clear_detail(message):
            agents.clear()
            graphs.clear()
            goal.set_text(message)
            scope.set_text("")
            graph_note.set_text("")
            result.get_buffer().set_text("")

        def show_mission(mission):
            state, note = mission_summary(mission, time.time())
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
            for child in mission["agents"]:
                agents[child["id"]] = child
                graphs.append(parent, (child["id"], child["role"], ", ".join(child["capabilities"]), child["status"]))
            graph.expand_all()
            graph_note.set_text(note)

        def selected_child(selection):
            model, row = selection.get_selected()
            selected = agents.get(model[row][0]) if row is not None else None
            result.get_buffer().set_text(result_text(selected) if selected else "")

        def run_read(load, apply):
            nonlocal request_id, pending_read
            request_id += 1
            current = request_id
            if pending_read is not None:
                pending_read.cancel()
            refresh.set_sensitive(False)
            notice.set_text("Reading the local supervisor…")

            def finish(value, error):
                if closed or current != request_id:
                    return False
                refresh.set_sensitive(True)
                notice.set_text(error)
                if error:
                    clear_detail("Mission data unavailable")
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

        def select_mission(selection):
            model, row = selection.get_selected()
            if row is not None:
                mission_id = int(model[row][0])
                clear_detail(f"Loading mission #{mission_id}…")
                run_read(lambda: reader.get(mission_id), show_mission)

        def reload_missions(_button=None):
            model, row = mission_view.get_selection().get_selected()
            previous = model[row][0] if row is not None else None
            missions.clear()
            clear_detail("Select a mission")

            def show_list(found):
                target = None
                observed_at = time.time()
                for mission in found:
                    mission_id = str(mission["mission_id"])
                    preview = " ".join(mission["goal"].split())
                    state, _note = mission_summary(mission, observed_at)
                    item = missions.append((mission_id, preview, state))
                    if target is None or mission_id == previous:
                        target = item
                if target is not None:
                    mission_view.get_selection().select_iter(target)
                else:
                    clear_detail("No missions recorded")

            run_read(reader.list, show_list)

        def on_destroy(_window):
            nonlocal closed
            closed = True
            executor.shutdown(wait=False, cancel_futures=True)

        graph.get_selection().connect("changed", selected_child)
        mission_view.get_selection().connect("changed", select_mission)
        refresh.connect("clicked", reload_missions)
        window.connect("destroy", on_destroy)
        window.show_all()
        reload_missions()

    app.connect("activate", activate)
    return app.run([])


if __name__ == "__main__":
    raise SystemExit(main())
