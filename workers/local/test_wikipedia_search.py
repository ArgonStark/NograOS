from contextlib import redirect_stdout
from email.message import Message
import io
import json
import subprocess
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import mission_rpc
import supervisor
import wikipedia_search as wiki


def response(data=None, *, status=200, raw=None, content_type="application/json; charset=utf-8"):
    headers = Message()
    headers["Content-Type"] = content_type
    result = Mock(status=status, headers=headers)
    result.read.return_value = json.dumps(data).encode() if raw is None else raw
    return result


class WikipediaSearchTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(wiki.http.client, "HTTPSConnection")
        self.connect = patcher.start()
        self.addCleanup(patcher.stop)
        self.connection = self.connect.return_value

    def test_https_request_uses_fixed_origin_and_returns_only_titles_and_page_links(self):
        query = "روش‌های GNOME &srlimit=400 /?next=https://example.invalid"
        reply = response({"query": {"search": [
            {"ns": 0, "title": "Desktop environment", "pageid": 12, "snippet": "ignored"},
            {"ns": 0, "title": "GNOME", "pageid": 13, "url": "https://example.invalid"},
        ]}, "continue": {"sroffset": 5}})
        self.connection.getresponse.return_value = reply
        self.assertEqual(wiki.fetch_results(query), {"status": "listed", "results": [
            {"title": "Desktop environment", "url": "https://en.wikipedia.org/w/index.php?curid=12"},
            {"title": "GNOME", "url": "https://en.wikipedia.org/w/index.php?curid=13"},
        ]})
        self.connect.assert_called_once_with("en.wikipedia.org", timeout=wiki.IO_TIMEOUT_S)
        self.connection.request.assert_called_once()
        method, target = self.connection.request.call_args.args
        self.assertEqual(method, "GET")
        url = urlsplit(target)
        self.assertEqual((url.scheme, url.netloc, url.path), ("", "", "/w/api.php"))
        self.assertEqual(parse_qs(url.query, keep_blank_values=True), {
            "action": ["query"], "list": ["search"], "srsearch": [query], "srnamespace": ["0"],
            "srlimit": ["5"], "srinfo": [""], "srprop": [""], "format": ["json"], "formatversion": ["2"],
        })
        self.assertEqual(self.connection.request.call_args.kwargs["headers"], {
            "Accept": "application/json", "User-Agent": wiki.USER_AGENT,
        })
        self.assertIn("https://github.com/ArgonStark/NograOS/issues", wiki.USER_AGENT)
        reply.read.assert_called_once_with(wiki.MAX_RESPONSE_BYTES + 1)
        self.connection.close.assert_called_once()

    def test_empty_http_and_mediawiki_errors_are_distinct(self):
        for reply, result in (
            (response({"query": {"search": []}}), {"status": "empty", "results": []}),
            (response(status=302), wiki.unavailable("redirect_rejected", http_status=302)),
            (response(status=429), wiki.unavailable("http_error", http_status=429)),
            (response({"error": {"code": "search-error", "info": "untrusted details"}}), wiki.unavailable("api_error")),
        ):
            with self.subTest(result=result):
                self.connection.getresponse.return_value = reply
                self.assertEqual(wiki.fetch_results("fixture"), result)
                if reply.status != 200:
                    reply.read.assert_not_called()
        self.assertEqual(self.connect.call_count, 4)
        self.assertEqual(self.connection.request.call_count, 4)

    def test_malformed_over_limit_and_unsafe_result_fields_are_rejected(self):
        good = {"ns": 0, "title": "GNOME", "pageid": 12}
        for reply in (
            response(raw=b"<html>", content_type="text/html"), response(raw=b"{"), response(raw=b"\xff"),
            response(raw=b" " * (wiki.MAX_RESPONSE_BYTES + 1)), response({"query": {"search": [good] * 6}}),
            response({"query": {"search": [dict(good, pageid=True)]}}),
            response({"query": {"search": [dict(good, pageid="12&next=example.invalid")]}}),
            response({"query": {"search": [dict(good, ns=6)]}}),
            response({"query": {"search": [dict(good, title="x\u202e")]}}),
            response({"query": {"search": [dict(good, title="\ud800")]}}),
        ):
            self.connection.getresponse.return_value = reply
            self.assertEqual(wiki.fetch_results("fixture"), wiki.unavailable("malformed_response"))

    def test_timeouts_and_transport_errors_keep_a_stable_report(self):
        for error, reason in ((TimeoutError(), "timeout"), (OSError("sensitive origin detail"), "transport_error")):
            with self.subTest(reason=reason):
                self.connection.getresponse.side_effect = error
                self.assertEqual(wiki.fetch_results("fixture"), wiki.unavailable(reason))
        with patch.object(wiki.subprocess, "run", side_effect=subprocess.TimeoutExpired([], wiki.WALL_TIMEOUT_S)):
            self.assertEqual(wiki.search("fixture")["reason"], "timeout")

    def test_only_owner_cli_query_crosses_the_helper_boundary(self):
        query = "GNOME &pageid=12"
        expired = subprocess.TimeoutExpired([], wiki.WALL_TIMEOUT_S)
        raw = json.dumps({"status": "empty", "results": []}).encode()
        completed = subprocess.CompletedProcess([], 0, stdout=raw, stderr=b"")
        for helper_result, status, code in ((completed, "empty", 0), (expired, "unavailable", 1)):
            with self.subTest(status=status), \
                    patch.object(wiki.subprocess, "run", side_effect=[helper_result]) as helper, \
                    patch.object(mission_rpc, "call", side_effect=lambda method, **params:
                                 supervisor.dispatch({"version": 1, "method": method, **params})), \
                    patch.object(supervisor.terminal, "open_history", side_effect=AssertionError), \
                    redirect_stdout(io.StringIO()) as out:
                self.assertEqual(mission_rpc.cli(["search-wikipedia", query]), code)
                self.assertEqual(json.loads(out.getvalue())["status"], status)
            self.assertNotIn(query, helper.call_args.args[0])
            self.assertEqual(helper.call_args.kwargs["input"], query.encode())
            self.assertEqual(helper.call_args.kwargs["env"], {})
            self.assertEqual(helper.call_args.kwargs["timeout"], wiki.WALL_TIMEOUT_S)

    def test_private_context_extra_fields_and_planner_grants_are_rejected(self):
        base = {"version": 1, "method": "research.wikipedia"}
        with patch.object(wiki.subprocess, "run", side_effect=AssertionError):
            for fields in ({}, {"query": None}, {"query": " "}, {"query": "a\n"}, {"query": "a\ud800"},
                           {"query": "é" * 101}, {"query": "x", "url": "https://example.invalid"},
                           {"query": "x", "document": "private"}, {"query": "x", "mission_id": 1}):
                with self.subTest(fields=fields), self.assertRaises(ValueError):
                    supervisor.dispatch({**base, **fields})
        with patch.object(supervisor, "structured_reply", return_value={"tasks": ["research.wikipedia"]}), \
                self.assertRaises(ValueError):
            supervisor.plan("Find a source", ["memory", "disk"])
