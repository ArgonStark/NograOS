"""Read-only native Wallet rendering for the physical Leader's verified observation."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

from treasury_view import leader_observation_text


def digest(obj):
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


class LeaderObservationTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        base = Path(self.home.name) / ".local/share/nograos/defi-observer"
        base.mkdir(mode=0o700, parents=True)
        state = base / "state"
        state.mkdir(mode=0o700)
        self.file = state / "last-verified.json"
        now = int(time.time())
        self.report = {
            "kind": "treasury_agent_decision_v1", "source": "mainnet_read_only", "network": "hedera:mainnet",
            "account": {"account":"0.0.52"}, "decision":"hold", "intent":None, "intent_sha256":None,
            "block":{"number":301, "timestamp":f"{now}.000000000", "hash":"0x"+"ab"*48},
            "evaluated_at":datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            "operator_policy":{"max_quote_age_seconds":30}, "reasons":["hbar_reserve_floor","private_fixture_text"],
        }
        self.preview = {
            "kind":"unsigned_treasury_review", "version":1,"network":"hedera:mainnet", "account":"0.0.52",
            "decision":"hold","approval_status":"observation_only", "signature":None, "transaction_bytes":None,
            "evidence_sha256":digest(self.report), "snapshot_sha256":"a"*64,"proposed_limits":None,
            "valid_until_unix_ms":(now+30)*1000, "block_url":"https://mainnet-public.mirrornode.hedera.com/api/v1/blocks/301",
            "review":"Arbitrary producer prose is never rendered.",
        }
        self.packet = {"evidence":{"report":self.report,"evidence_sha256":digest(self.report)}, "preview":self.preview}

    def write(self):
        self.file.write_text(json.dumps(self.packet))
        self.file.chmod(0o600)

    def read(self):
        path = Path(__file__).with_name("leader-treasury-observation.mjs")
        result = subprocess.run([shutil.which("node"),path],stdout=subprocess.PIPE,check=True,timeout=3,
                                env={"HOME":self.home.name})
        return json.loads(result.stdout)

    def test_hash_sources_and_window_are_bound_and_display_expires(self):
        self.write()
        result = self.read()
        self.assertEqual(result["state"],"verified")
        self.assertEqual(result["reasons"],["HBAR reserve floor"])
        self.assertNotIn("Arbitrary",str(result))
        self.assertIn("Current · Hold · Observed account 0.0.52",leader_observation_text(result,result["expires"]-1))
        self.assertIn("Expired · Hold",leader_observation_text(result,result["expires"]))
        for key, bad in [("account","0.0.53"),("valid_until_unix_ms",self.preview["valid_until_unix_ms"]+1),
                         ("signature","fake"),("transaction_bytes","fake"),("evidence_sha256","b"*64)]:
            with self.subTest(key=key):
                original = self.preview[key]
                self.preview[key] = bad
                self.write()
                self.assertEqual(self.read()["state"], "invalid")
                self.preview[key] = original
        self.report["reasons"].append("changed")
        self.write()
        self.assertEqual(self.read()["state"],"invalid")

    def test_proposal_remains_display_only(self):
        self.report.update(decision="proposal", intent={"recipient":"0.0.52","payer_account":"0.0.52","network":"hedera:mainnet"})
        self.report["intent_sha256"]=digest(self.report["intent"])
        self.preview.update(decision="proposal",proposed_limits=self.report["intent"],evidence_sha256=digest(self.report))
        self.packet["evidence"]["evidence_sha256"]=digest(self.report)
        self.write()
        result=self.read()
        self.assertEqual(result["decision"],"proposal")
        self.assertNotIn("intent",result)
        self.assertNotIn("proposed_limits",result)

    def test_missing_oversized_unsafe_and_special_file_are_unavailable(self):
        self.assertEqual(self.read()["state"],"missing")
        self.write()
        self.file.chmod(0o644)
        self.assertEqual(self.read()["state"],"invalid")
        self.file.chmod(0o600)
        self.file.write_bytes(b" "*262145)
        self.assertEqual(self.read()["state"],"invalid")
        target = self.file.with_suffix(".elsewhere")
        self.file.rename(target)
        self.file.symlink_to(target)
        self.assertEqual(self.read()["state"],"invalid")
        self.file.unlink()
        os.link(target, self.file)
        self.assertEqual(self.read()["state"], "invalid")
        self.file.unlink()
        os.mkfifo(self.file, 0o600)
        self.assertEqual(self.read()["state"],"invalid")
