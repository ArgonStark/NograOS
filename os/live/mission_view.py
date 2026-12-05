#!/usr/bin/env python3
"""Open and manage missions in the private NograOS desktop session."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import time

from mission_view_client import MissionController, SupervisorUnavailable, TimelineUnavailable, mission_id_valid
from native_routes import open_route
from native_style import brand_mark, caption, status, style_window, styled


ACTIVE_MISSIONS = {"new", "running", "failed", "deferred"}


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
    elif status in ACTIVE_MISSIONS and observed_at >= mission["deadline"]:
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



def graph_connectors(start, branches, end):
    """Return the two cubic paths for each visible, measured branch."""
    def edge(origin, target):
        middle = (origin[0] + target[0]) / 2
        return origin, (middle, origin[1]), (middle, target[1]), target

    def left(rect):
        x, y, _w, h = rect
        return x, y + h / 2

    def right(rect):
        x, y, w, h = rect
        return x + w, y + h / 2

    return [segment for branch in branches for segment in
            (edge(right(start), left(branch)), edge(right(branch), left(end)))]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group()
    target.add_argument("--mission-id", type=int, help="open the exact mission ID returned by nogra-shell")
    target.add_argument("--wallet", action="store_true", help="open the native Wallet")
    args = parser.parse_args(argv)
    if args.mission_id is not None and not mission_id_valid(args.mission_id):
        parser.error("invalid mission ID")
    import gi
    gi.require_version("Gtk", "3.0")
    try:
        gi.require_foreign("cairo")
        cairo_available = True
    except ImportError:
        cairo_available = False
    from gi.repository import Gio, GLib, Gtk, Pango
    from model_memory_view import model_memory_window

    if args.wallet:
        app = Gtk.Application(application_id="org.nograos.Wallet")
    else:
        app = Gtk.Application(application_id="org.nograos.MissionViewer", flags=Gio.ApplicationFlags.NON_UNIQUE)

    def activate(application):
        if application.get_active_window():
            application.get_active_window().present()
            return
        if args.wallet:
            open_route("wallet", None, Gtk, Gio, GLib, application=application)
            return
        reader = MissionController()
        window = Gtk.ApplicationWindow(application=application, title="NograOS Mission Control")
        window.set_default_size(1100, 720)
        window.set_size_request(760, 500)
        style_window(window, Gtk, subtitle="Private supervisor")
        split = Gtk.Paned(orientation=Gtk.Orientation.HORIZONTAL)
        split.set_position(212)
        window.add(split)
        sidebar = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=5), "nogra-sidebar")
        split.pack1(sidebar, resize=False, shrink=False)
        layout = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=9, margin=18)
        split.pack2(layout, resize=True, shrink=True)

        def label(text="", wrap=False, *, selectable=False):
            return Gtk.Label(label=text, xalign=0, selectable=selectable, wrap=wrap)

        def scroll(widget, height=0):
            area = Gtk.ScrolledWindow()
            area.set_policy(Gtk.PolicyType.AUTOMATIC, Gtk.PolicyType.AUTOMATIC)
            if height:
                area.set_min_content_height(height)
            area.add(widget)
            return area

        def column(view, title, index, expand=False, min_width=0):
            cell = Gtk.CellRendererText(ellipsize=Pango.EllipsizeMode.END)
            tree_column = Gtk.TreeViewColumn(title, cell, text=index)
            tree_column.set_expand(expand)
            tree_column.set_resizable(True)
            if min_width:
                tree_column.set_min_width(min_width)
            view.append_column(tree_column)

        brand = styled(Gtk.Box(spacing=9, margin_bottom=9), "nogra-brand-header")
        brand.pack_start(brand_mark(Gtk, 29), False, False, 0)
        brand.pack_start(styled(label("NograOS"), "nogra-brand"), False, False, 0)
        sidebar.pack_start(brand, False, False, 0)

        def navigation(button, title, icon):
            child = button.get_child()
            if child is not None:
                button.remove(child)
            content = Gtk.Box(spacing=9)
            content.pack_start(Gtk.Image.new_from_icon_name(icon, Gtk.IconSize.MENU), False, False, 0)
            content.pack_start(label(title), True, True, 0)
            button.add(content)
            button.get_accessible().set_name(title)
            sidebar.pack_start(styled(button, "nogra-nav"), False, False, 0)
            return button

        mission_nav = styled(navigation(Gtk.Button(), "Mission Control", "view-grid-symbolic"), "nogra-nav-active")
        graph_nav = navigation(Gtk.Button(), "Agent graph", "view-list-tree-symbolic")
        shell_nav = navigation(Gtk.Button(), "Nogra Shell", "utilities-terminal-symbolic")

        def open_shell(_button):
            try:
                launcher = Gio.DesktopAppInfo.new("nogra-agent-terminal.desktop")
                if launcher and launcher.launch([], None):
                    return
            except (TypeError, GLib.Error):
                pass
            show_notice(notice, "The installed Nogra Shell launcher is unavailable.")

        shell_nav.connect("clicked", open_shell)
        owner_info = navigation(Gtk.Button(), "System", "preferences-system-symbolic")
        owner_info.set_tooltip_text("Model & Memory")
        for route, name, icon in (("market", "Marketplace", "system-software-install-symbolic"),
                                  ("wallet", "Wallet", "wallet-symbolic"),
                                  ("identity", "Identity", "avatar-default-symbolic")):
            route_button = navigation(Gtk.Button(), name, icon)
            route_button.connect("clicked", lambda _button, selected=route: open_route(selected, window, Gtk, Gio, GLib))

        sidebar.pack_start(Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL, margin_top=4, margin_bottom=4),
                           False, False, 0)
        sidebar.pack_start(styled(label("Saved missions"), "nogra-section-title"), False, False, 0)

        header = Gtk.Box(spacing=7)
        layout.pack_start(header, False, False, 0)
        title = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        title.pack_start(styled(label("Mission Control"), "nogra-heading"), False, False, 0)
        header.pack_start(title, True, True, 0)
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
        refresh = Gtk.Button.new_with_label("Refresh")
        refresh.set_valign(Gtk.Align.CENTER)
        new = styled(Gtk.Button.new_with_label("New mission"), "nogra-primary")
        new.set_valign(Gtk.Align.CENTER)
        header.pack_start(refresh, False, False, 0)
        header.pack_start(new, False, False, 0)
        notice = styled(label(wrap=True, selectable=True), "nogra-muted")
        notice.set_no_show_all(True)
        notice.get_accessible().set_name("Supervisor status")
        layout.pack_start(notice, False, False, 0)

        missions = Gtk.ListStore(str, str, str)
        mission_view = Gtk.TreeView(model=missions, enable_search=False)
        mission_view.get_accessible().set_name("Saved missions")
        column(mission_view, "Goal", 1, expand=True)
        column(mission_view, "State", 2, min_width=105)
        sidebar.pack_start(scroll(mission_view), True, True, 0)
        mission_nav.connect("clicked", lambda _button: mission_view.grab_focus())

        detail = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
        layout.pack_start(scroll(detail), True, True, 0)
        overview = Gtk.Box(spacing=10)
        detail.pack_start(overview, False, False, 0)
        hero = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=7), "nogra-status-card")
        hero.set_halign(Gtk.Align.FILL)
        hero.set_hexpand(True)
        overview.pack_start(hero, True, True, 0)
        marker = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL), "nogra-mission-marker")
        marker.set_halign(Gtk.Align.CENTER)
        marker.set_size_request(58, 58)
        mission_icon = Gtk.Image.new_from_icon_name("view-grid-symbolic", Gtk.IconSize.DND)
        marker.set_center_widget(mission_icon)
        hero.pack_start(marker, False, False, 0)
        mission_heading = Gtk.Box(spacing=6, halign=Gtk.Align.CENTER)
        hero.pack_start(mission_heading, False, False, 0)
        mission_ref = styled(label(), "nogra-muted")
        mission_heading.pack_start(mission_ref, False, False, 0)
        mission_status = styled(label(), "nogra-status")
        mission_status.set_no_show_all(True)
        mission_heading.pack_start(mission_status, False, False, 0)
        goal = styled(label(wrap=True, selectable=True), "nogra-goal")
        goal.set_xalign(0.5)
        goal.set_justify(Gtk.Justification.CENTER)
        goal.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR)
        goal.set_max_width_chars(40)
        hero.pack_start(goal, False, False, 0)
        scope = styled(label(wrap=True, selectable=True), "nogra-muted")
        scope.set_xalign(0.5)
        scope.set_justify(Gtk.Justification.CENTER)
        scope.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR)
        hero.pack_start(scope, False, False, 0)

        facts = Gtk.Grid(row_spacing=7, column_spacing=7, column_homogeneous=True, row_homogeneous=True)
        overview.pack_start(facts, False, False, 0)

        def fact(title, icon, index):
            tile = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4), "nogra-fact")
            tile.set_size_request(100, -1)
            facts.attach(tile, index % 2, index // 2, 1, 1)
            header = Gtk.Box(spacing=5)
            header.pack_start(styled(Gtk.Image.new_from_icon_name(icon, Gtk.IconSize.MENU), "nogra-fact-icon"),
                              False, False, 0)
            header.pack_start(caption(Gtk, title), False, False, 0)
            tile.pack_start(header, False, False, 0)
            value = styled(label("—", wrap=True), "nogra-section-title")
            value.set_max_width_chars(18)
            tile.pack_start(value, False, False, 0)
            return value

        participants = fact("Agents", "system-users-symbolic", 0)
        capabilities = fact("Granted tools", "applications-system-symbolic", 1)
        privacy = fact("External data", "changes-prevent-symbolic", 2)
        spending = fact("Spent / budget", "wallet-symbolic", 3)
        controls = Gtk.Box(spacing=8)
        resume = styled(Gtk.Button.new_with_label("Run / resume"), "nogra-primary")
        cancel = Gtk.Button.new_with_label("Cancel mission")
        for button in (resume, cancel):
            controls.pack_start(button, False, False, 0)
        detail.pack_start(controls, False, False, 0)
        action_notice = label(wrap=True)
        action_notice.set_no_show_all(True)
        detail.pack_start(action_notice, False, False, 0)
        tabs = Gtk.Notebook()
        detail.pack_start(tabs, True, True, 0)
        graph_page = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=8), "nogra-tab-content")
        tabs.append_page(graph_page, label("Agent graph"))
        flow_panel = styled(Gtk.Overlay(), "nogra-flow")
        flow = Gtk.Box(spacing=34, halign=Gtk.Align.CENTER, margin=9)
        flow.get_accessible().set_name("Mission flow")
        flow_panel.add(flow)
        canvas = Gtk.DrawingArea()
        flow_panel.add_overlay(canvas)
        flow_panel.set_overlay_pass_through(canvas, True)
        canvas.set_can_focus(False)
        vertices = []
        graph_page.pack_start(flow_panel, False, False, 0)

        def draw_connectors(area, context):
            width, height = area.get_allocated_width(), area.get_allocated_height()

            def bounds(widget):
                point = widget.translate_coordinates(area, 0, 0)
                if point is None or (len(point) == 3 and not point[0]):
                    return None
                return (*point[-2:], widget.get_allocated_width(), widget.get_allocated_height())

            boxes = [bounds(widget) for widget in vertices]
            boxes = [box for box in boxes if box is not None]
            context.set_source_rgba(0.58, 0.65, 0.86, 0.22)
            for x in range(7, width, 15):
                for y in range(7, height, 15):
                    if not any(px <= x < px + w and py <= y < py + h for px, py, w, h in boxes):
                        context.rectangle(x, y, 1.4, 1.4)
            context.fill()
            if len(boxes) < 3 or len(boxes) != len(vertices):
                return False
            context.set_line_width(1.7)
            for index, (origin, control_in, control_out, target) in enumerate(graph_connectors(
                    boxes[0], boxes[1:-1], boxes[-1])):
                color = (0.50, 0.65, 1.0, 0.8) if index % 2 == 0 else (0.65, 0.69, 0.99, 0.75)
                context.set_source_rgba(*color)
                context.move_to(*origin)
                context.curve_to(*control_in, *control_out, *target)
                context.stroke()
            return False

        if cairo_available:
            canvas.connect("draw", draw_connectors)
        graph_nav.connect("clicked", lambda _button: tabs.set_current_page(0))
        graphs = Gtk.TreeStore(str, str, str, str)
        graph = Gtk.TreeView(model=graphs, enable_search=False)
        graph.get_accessible().set_name("Agent graph")
        for index, (name, width) in enumerate((("Node", 62), ("Role", 120), ("Capability", 134), ("State", 104))):
            column(graph, name, index, expand=index == 1, min_width=width)
        graph_page.pack_start(scroll(graph, 118), True, True, 0)
        graph_note = styled(label(wrap=True), "nogra-muted")
        graph_note.set_no_show_all(True)
        graph_page.pack_start(graph_note, False, False, 0)
        graph_page.pack_start(styled(label("Selected child result"), "nogra-section-title"), False, False, 0)
        result = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
        result.set_top_margin(7)
        result.set_bottom_margin(7)
        result.get_accessible().set_name("Selected child result")
        graph_page.pack_start(scroll(result, 100), True, True, 0)
        timeline_page = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=8), "nogra-tab-content")
        tabs.append_page(timeline_page, label("Timeline"))
        timeline = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
        timeline.set_top_margin(7)
        timeline.set_bottom_margin(7)
        timeline.get_accessible().set_name("Recorded mission timeline")
        timeline_page.pack_start(scroll(timeline, 150), True, True, 0)
        more = Gtk.Button.new_with_label("Load more events")
        timeline_page.pack_start(more, False, False, 0)
        budget = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, editable=False, left_margin=8, right_margin=8)
        budget.set_top_margin(7)
        budget.set_bottom_margin(7)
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
            active = current is not None and current["status"] in ACTIVE_MISSIONS
            resume.set_sensitive(active and current_id not in running and current_id not in cancelling)
            cancel.set_sensitive(active and current_id not in cancelling)
            more.set_sensitive(more_events and not reading)

        def show_notice(widget, message):
            widget.set_text(message)
            widget.set_visible(bool(message))

        def reset_mission(message):
            nonlocal current, cursor, more_events, timeline_missing
            current = None
            window.set_title("NograOS Mission Control")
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
            vertices.clear()
            for node in flow.get_children():
                flow.remove(node)
            canvas.queue_draw()
            mission_ref.set_text("")
            mission_status.hide()
            goal.set_text(message)
            scope.set_text("")
            for value in (participants, capabilities, privacy, spending):
                value.set_text("—")
            show_notice(graph_note, "")
            result.get_buffer().set_text("")

        def show_mission(mission):
            nonlocal current
            state, note = mission_summary(mission, time.time())
            model, row = graph.get_selection().get_selected()
            previous_child = model[row][0] if row is not None else None
            current = mission
            window.set_title(f"NograOS Mission Control · #{mission['mission_id']} · {state}")
            clear_detail(mission["goal"])
            mission_ref.set_text(f"Mission #{mission['mission_id']}")
            tone = {"Completed": "positive", "Running": "activity", "Failed": "warning", "Deferred": "warning",
                    "Deadline expired": "warning", "Deadline passed": "warning"}.get(state, "neutral")
            status(mission_status, state, tone)
            mission_status.show()
            allowed = ", ".join(mission["capabilities"]) or "None"
            external_data = "Allowed" if mission["external_data_allowed"] else "Disabled"
            scope.set_text(f"Created {utc(mission['created_at'])} · Deadline {utc(mission['deadline'])}")
            participants.set_text(str(len(mission["agents"])))
            capabilities.set_text(allowed)
            privacy.set_text(external_data)
            spending.set_text(f"{mission['spent_tinybar']} / {mission['external_budget_tinybar']} tinybar")
            parent = graphs.append(None, (str(mission["mission_id"]), "Supervisor", allowed, state))
            selected = None
            branches = []
            for child in mission["agents"]:
                agents[child["id"]] = child
                row = graphs.append(parent, (child["id"], child["role"], ", ".join(child["capabilities"]), child["status"]))
                branches.append((child, row))
                if child["id"] == previous_child or selected is None:
                    selected = row
            graph.expand_all()
            draw_flow(state, branches)
            if selected is not None:
                graph.get_selection().select_iter(selected)
            show_notice(graph_note, note)
            model, row = mission_view.get_selection().get_selected()
            if row is not None and model[row][0] == str(current_id):
                model.set_value(row, 2, state)
            update_actions()

        def draw_flow(state, branches):
            def node(title, subtitle):
                card = styled(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3), "nogra-flow-node")
                card.set_valign(Gtk.Align.CENTER)
                card.pack_start(styled(label(title), "nogra-section-title"), False, False, 0)
                card.pack_start(styled(label(subtitle, wrap=True), "nogra-muted"), False, False, 0)
                return card

            start = node("Goal", "Supervisor")
            target = node("Result", state)
            vertices.append(start)
            flow.pack_start(start, False, False, 0)
            roles = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
            roles.set_size_request(170, -1)
            flow.pack_start(roles, True, True, 0)
            if not branches:
                roles.pack_start(node("Agents", "None assigned"), False, False, 0)
            for child, row in branches[:3]:
                button = styled(Gtk.Button(), "nogra-flow-agent")
                role = label(child["role"])
                role.set_ellipsize(Pango.EllipsizeMode.END)
                body = Gtk.Box(spacing=7)
                body.pack_start(Gtk.Image.new_from_icon_name("applications-system-symbolic", Gtk.IconSize.MENU),
                                False, False, 0)
                body.pack_start(role, True, True, 0)
                badge = styled(label(), "nogra-status")
                child_state = child["status"]
                tone = {"completed": "positive", "running": "activity", "failed": "warning"}
                status(badge, child_state.capitalize(), tone.get(child_state, "neutral"))
                body.pack_end(badge, False, False, 0)
                button.add(body)
                button.get_accessible().set_name(f"Inspect agent {child['role']}")
                button.connect("clicked", lambda _button, selected=row: graph.get_selection().select_iter(selected))
                roles.pack_start(button, False, False, 0)
                vertices.append(button)
            if len(branches) > 3:
                remaining = len(branches) - 3
                roles.pack_start(styled(label(f"+{remaining} in agent list"), "nogra-muted"), False, False, 0)
            flow.pack_end(target, False, False, 0)
            vertices.append(target)
            flow.show_all()
            canvas.queue_draw()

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
            show_notice(notice, "Reading the local supervisor…")

            def finish(value, error):
                nonlocal reading
                if closed or current != request_id:
                    return False
                reading = False
                refresh.set_sensitive(True)
                show_notice(notice, error)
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
            show_notice(action_notice, message)

            def finish(value, error):
                if not closed:
                    show_notice(action_notice, error)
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
            style_window(dialog, Gtk)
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
            style_window(dialog, Gtk)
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
            if not reading and current is not None and (current["status"] in {"new", "running", "deferred"} or current_id in running):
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
