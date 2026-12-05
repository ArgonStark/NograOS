from contextlib import closing, redirect_stdout
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import time
import unittest
from unittest.mock import patch

import plugin_broker as pb


def capability(handler, role="analyst"):
    reviewed, _, maximum = pb.ADAPTERS[handler]
    return {"handler": handler, "adapter_version": 1, "role": role, **deepcopy(reviewed), "limits": dict(maximum)}


def manifest(version=1, handlers=("json.dataset_stats", "text.outline")):
    return {"schema": 1, "id": "owner.notes", "version": version, "name": "Notes tools",
            "capabilities": [capability(h) for h in handlers]}


DATA = json.dumps([{"a": 1, "b": "x"}, {"a": 3}, {"a": 2.0, "c": None}])
DOC = "# Title\nbody\n## Part one\ntext\n### Deep\n#nospace\n"


class BrokerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(os.environ, {"XDG_STATE_HOME": tmp.name})
        env.start()
        self.addCleanup(env.stop)
        self.db = pb.open_db()
        self.addCleanup(self.db.close)

    def call(self, m, handler="json.dataset_stats", role="analyst", text=DATA, data_class="owner_document"):
        return pb.invoke(self.db, m, handler, role, {"text": text}, data_class)

    def test_actual_calls_and_persistent_private_store(self):
        m = manifest()
        pb.grant(self.db, m, "json.dataset_stats", "analyst", 600)
        pb.grant(self.db, m, "text.outline", "analyst", 600)
        stats = self.call(m)["result"]
        self.assertEqual(stats["rows"], 3)
        a = next(c for c in stats["columns"] if c["column"] == "a")
        self.assertEqual((a["numeric"], a["min"], a["max"], a["mean"]), (3, 1, 3, 2.0))
        outline = self.call(m, "text.outline", text=DOC)["result"]
        self.assertEqual([(h["level"], h["title"], h["line"]) for h in outline["headings"]],
                         [(1, "Title", 1), (2, "Part one", 3), (3, "Deep", 5)])
        path = pb.state_path()
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        with closing(pb.open_db()) as again:
            self.assertEqual(len(pb.list_grants(again)), 2)
            self.assertEqual(pb.invoke(again, m, "text.outline", "analyst", {"text": DOC}, "public")["handler"],
                             "text.outline")

    def test_ungranted_handler_denied(self):
        m = manifest()
        pb.grant(self.db, m, "text.outline", "analyst", 600)
        with self.assertRaises(pb.PluginDenied):
            self.call(m)

    def test_expired_grant(self):
        m = manifest()
        pb.grant(self.db, m, "json.dataset_stats", "analyst", 5)
        with patch.object(pb.time, "time", return_value=time.time() + 10), self.assertRaises(pb.PluginDenied):
            self.call(m)

    def test_tampered_digest_and_version_change(self):
        m = manifest()
        pb.grant(self.db, m, "json.dataset_stats", "analyst", 600)
        tampered = deepcopy(m)
        tampered["name"] = "Notes tools!"
        with self.assertRaises(pb.PluginDenied):
            self.call(tampered)
        with self.assertRaises(pb.PluginDenied):
            self.call(manifest(version=2))
        smaller = deepcopy(m)
        smaller["capabilities"][0]["limits"]["rows"] = 1
        with self.assertRaises(pb.PluginDenied):
            self.call(smaller)
        self.assertEqual(self.call(m)["version"], 1)

    def test_wrong_role(self):
        m = manifest()
        pb.grant(self.db, m, "json.dataset_stats", "analyst", 600)
        with self.assertRaises(pb.PluginDenied):
            self.call(m, role="admin")
        with self.assertRaises(pb.PluginDenied):
            pb.grant(self.db, m, "json.dataset_stats", "admin", 600)

    def test_private_data_boundary(self):
        m = manifest()
        pb.grant(self.db, m, "json.dataset_stats", "analyst", 600)
        for cls in ("owner_private", "credential", "unknown"):
            with self.subTest(cls=cls), self.assertRaises(pb.PluginDenied):
                self.call(m, data_class=cls)
        for drift in ({"destination": "en.wikipedia.org"}, {"sent_fields": ["text"]},
                      {"accepts": ["owner_document", "owner_private"]}):
            bad = manifest()
            bad["capabilities"][0]["data_boundary"].update(drift)
            with self.subTest(drift=drift), self.assertRaises(pb.PluginDenied):
                pb.validate_manifest(bad)

    def test_manifest_cannot_expand_adapters_or_limits(self):
        cases = []
        bad = manifest(); bad["capabilities"][0]["handler"] = "os.system"; cases.append(bad)
        bad = manifest(); bad["capabilities"][0]["effect"] = "execute"; cases.append(bad)
        bad = manifest(); bad["capabilities"][0]["limits"]["input_bytes"] = 10**9; cases.append(bad)
        bad = manifest(); bad["capabilities"][0]["command"] = "sh"; cases.append(bad)
        bad = manifest(); bad["version"] = True; cases.append(bad)
        bad = manifest(); bad["capabilities"].append(capability("text.outline")); cases.append(bad)
        for case in cases:
            with self.assertRaises(pb.PluginDenied):
                pb.validate_manifest(case)

    def test_revoke(self):
        m = manifest()
        g = pb.grant(self.db, m, "json.dataset_stats", "analyst", 600)
        self.call(m)
        self.assertIsNotNone(pb.revoke(self.db, g["grant_id"])["revoked_at"])
        with self.assertRaises(pb.PluginDenied):
            self.call(m)

    def test_bounded_inputs(self):
        m = manifest()
        pb.grant(self.db, m, "json.dataset_stats", "analyst", 600)
        for text in ("{not json", json.dumps({"a": 1}), json.dumps([{"k%d" % i: 1 for i in range(65)}])):
            with self.subTest(text=text[:20]), self.assertRaises(pb.PluginDenied):
                self.call(m, text=text)

    def test_owner_cli(self):
        path = self.root / "m.json"
        path.write_text(json.dumps(manifest()))
        data = self.root / "d.json"
        data.write_text(DATA)
        out = io.StringIO()
        with redirect_stdout(out):
            pb.cli(["review", str(path)])
        reviewed = json.loads(out.getvalue())
        with self.assertRaises(pb.PluginDenied):
            pb.cli(["grant", str(path), "json.dataset_stats", "--role", "analyst", "--digest", "0" * 64])
        out = io.StringIO()
        with redirect_stdout(out):
            pb.cli(["grant", str(path), "json.dataset_stats", "--role", "analyst", "--digest", reviewed["digest"]])
            pb.cli(["run", str(path), "json.dataset_stats", "--role", "analyst", "--input", str(data)])
        self.assertIn('"rows": 3', out.getvalue())
        with self.assertRaises(pb.PluginDenied):
            pb.cli(["run", str(path), "json.dataset_stats", "--role", "analyst", "--input", str(data),
                    "--data-class", "owner_private"])


if __name__ == "__main__":
    unittest.main()
