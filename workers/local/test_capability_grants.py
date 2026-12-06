from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import capability_grants as cg
import mission_rpc
from test_tool_registry import owner_socket


class GrantTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(os.environ, {"XDG_STATE_HOME": tmp.name, "XDG_RUNTIME_DIR": tmp.name})
        env.start()
        self.addCleanup(env.stop)
        self.db = cg.open_grants()
        self.addCleanup(self.db.close)
        self.calls = []

    def call(self, method, **params):
        self.calls.append((method, params))
        return {"status": "ok"}

    def test_profile_public_discovery_quote_ceiling_and_mid_mission_revocation(self):
        g = cg.create("market-scout", quote_ceiling="16000", db=self.db)["grant_id"]
        quotes = []
        steps = [{"action": "public.discover", "params": {"query": "inference"}},
                 {"action": "economic.quote", "params": {"prompt": "hi", "max_amount_atomic": "99999"}},
                 {"action": "economic.quote", "params": {"prompt": "hi", "max_amount_atomic": "15000"}},
                 {"action": "lab.test", "params": {"path": "/"}},
                 {"action": "shell", "params": {"cmd": "rm -rf /"}}]
        out = cg.run_plan(g, steps, call=self.call, quote=lambda p: quotes.append(p) or {"q": 1}, db=self.db)
        self.assertEqual([c["status"] for c in out["children"]],
                         ["completed", "denied", "completed", "denied", "denied"])
        self.assertEqual(out["children"][1]["reason"], "over_quote_ceiling")
        self.assertEqual(self.calls, [("service.discover", {"query": "inference"})])
        self.assertEqual(len(quotes), 1)

        def revoking_call(method, **params):
            cg.revoke(g, db=self.db)
            return {}
        out = cg.run_plan(g, [{"action": "inference.status", "params": {}},
                              {"action": "public.discover", "params": {"query": "x"}},
                              {"action": "public.discover", "params": {"query": "y"}}],
                          call=revoking_call, quote=None, db=self.db)
        self.assertEqual([c["status"] for c in out["children"]], ["completed", "denied"])
        self.assertEqual(out["children"][1]["reason"], "owner_revoked")
        types = [e["type"] for e in cg.timeline(g, db=self.db)["events"]]
        self.assertIn("revoked", types)
        self.assertEqual(types[-1], "child_denied")

    def test_workspace_root_and_expiry(self):
        now = [1000]
        (self.root / "a").mkdir()
        g = cg.create("lab-coder", actions=["workspace.read"], root=str(self.root), lifetime=60,
                      db=self.db, clock=lambda: now[0])["grant_id"]
        out = cg.run_plan(g, [{"action": "workspace.read", "params": {"path": str(self.root / "a/..")}},
                              {"action": "workspace.read", "params": {"path": "/etc"}},
                              {"action": "lab.test", "params": {"path": str(self.root)}}],
                          call=self.call, quote=None, db=self.db, clock=lambda: now[0])
        self.assertEqual([c.get("reason") for c in out["children"]],
                         [None, "outside_workspace_root", "invalid_capability"])
        now[0] = 2000
        out = cg.run_plan(g, [{"action": "workspace.read", "params": {"path": str(self.root)}}],
                          call=self.call, quote=None, db=self.db, clock=lambda: now[0])
        self.assertEqual(out["children"][0]["reason"], "deadline_expired")
        self.assertEqual(len(self.calls), 1)

    def test_create_rejects_out_of_profile_and_untyped_ceilings(self):
        for kwargs in ({"actions": ["lab.test"]}, {"quote_ceiling": "1.5"}, {"max_calls": True},
                       {"quote_ceiling": "0"}, {"lifetime": 10**9}):
            with self.subTest(kwargs=kwargs), self.assertRaises(cg.GrantDenied):
                cg.create("market-scout", **{"quote_ceiling": "10", **kwargs}, db=self.db)


    def test_owner_socket_inspects_workspace_and_denies_an_ungranted_action(self):
        grant = cg.create("lab-coder", actions=["workspace.read"], root=str(self.root),
                          max_calls=1, db=self.db)
        (self.root / "pyproject.toml").write_text("[project]\nname = 'fixture'\n")
        steps = [{"action": "lab.test", "params": {"path": str(self.root)}},
                 {"action": "workspace.read", "params": {"path": str(self.root)}},
                 {"action": "workspace.read", "params": {"path": str(self.root)}}]
        result = io.StringIO()
        with owner_socket(self.root), redirect_stdout(result):
            self.assertEqual(mission_rpc.cli(["grant-run", str(grant["grant_id"]), json.dumps(steps)]), 1)
        children = json.loads(result.getvalue())["children"]
        self.assertEqual(children[0]["reason"], "invalid_capability")
        self.assertEqual(children[1]["result"]["markers"], ["pyproject.toml"])
        self.assertEqual(children[1]["result"]["ecosystems"], ["python"])
        self.assertEqual(children[2]["reason"], "call_ceiling_reached")
        events = cg.timeline(grant["grant_id"], db=self.db)
        self.assertEqual([event["type"] for event in events["events"]],
                         ["created", "child_denied", "child_started", "child_completed", "child_denied"])

    def test_untyped_and_duplicate_plan_fields_fail_closed(self):
        grant = cg.create("market-scout", actions=["public.discover"], db=self.db)
        bad = [{"action": [], "params": {}},
               {"action": "public.discover", "params": {"query": ["private"]}},
               {"action": "public.discover", "params": {"query": "\ud800"}},
               {"action": "public.discover", "params": {"query": "valid"}, "extra": True}]
        out = cg.run_plan(grant["grant_id"], bad, call=self.call, quote=None, db=self.db)
        self.assertEqual([c["status"] for c in out["children"]], ["denied"] * 4)
        self.assertFalse(self.calls)
        with self.assertRaises(ValueError):
            cg.read_plan('[{"action":"public.discover","action":"inference.status","params":{}}]')
        with self.assertRaises(cg.GrantDenied):
            cg.read_plan(" " * (cg.MAX_PLAN_BYTES + 1))

    def test_revocation_is_idempotent_even_at_zero_timestamp(self):
        grant = cg.create("researcher", actions=["inference.status"], db=self.db, clock=lambda: 0)
        gid = grant["grant_id"]
        self.assertEqual(cg.revoke(gid, db=self.db, clock=lambda: 0)["state"], "revoked")
        cg.revoke(gid, db=self.db, clock=lambda: 0)
        self.assertEqual([e["type"] for e in cg.timeline(gid, db=self.db)["events"]], ["created", "revoked"])


if __name__ == "__main__":
    unittest.main()
