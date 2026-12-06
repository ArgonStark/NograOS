"""Synthetic owner controls for the native Treasury panel."""
import json
import os
import subprocess
import unittest
from unittest.mock import Mock, patch

import treasury_view as view


EVIDENCE_ID = "c" * 64
APPROVAL = "SWAP " + "a" * 12
PASSPHRASE = "synthetic local wallet passphrase"
EVIDENCE = {
    "evidence_sha256": EVIDENCE_ID,
    "report": {
        "intent_sha256": "a" * 64,
        "operator_policy": {"max_total_debit_tinybar": "200"},
        "intent": {
            "payer_account": "0.0.900001",
            "recipient_evm": "0x00000000000000000000000000000000000dbba1",
            "maximum_total_debit_tinybar": "110",
            "minimum_out_usdc_atomic": "10",
            "amount_in_tinybar": "100",
            "maximum_network_fee_tinybar": "10",
        },
    },
}


class TreasuryViewTests(unittest.TestCase):
    def test_venue_labels_distinguish_v1_v2_hold_and_unrecognized_options(self):
        names = ["saucerswap_v1_hbar_to_usdc", "saucerswap_v2_hbar_to_usdc", "hold", "another_protocol"]
        rows = [dict(option=name, amount_in_tinybar="100000000", status="available", reasons=[])
                for name in names]
        rows[0]["estimate"] = {"minimum_out_usdc_atomic": "1200000", "maximum_total_debit_tinybar": "100001000"}
        rows[1]["estimate"] = {"minimum_out_usdc_atomic": "1300000", "network_fee_tinybar": "1000"}
        text = view.report_text({"decision": "hold", "options": rows})
        for label in ("SaucerSwap V1 · 1 HBAR", "SaucerSwap V2 · 1 HBAR", "another_protocol · available"):
            self.assertIn(label, text)
        self.assertEqual(text.count("Hold HBAR"), 1)
        self.assertIn("Minimum output 1.3 USDC", text)
        self.assertEqual(text.count("Maximum debit"), 1)

    def test_owner_consent_exact_and_local(self):
        gtk = Mock()
        gtk.ResponseType.OK = -5
        gtk.ResponseType.CANCEL = -6
        dialog = gtk.Dialog.return_value
        confirmation, phrase = Mock(), Mock()
        phrase.get_text.return_value = PASSPHRASE
        gtk.Entry.side_effect = [confirmation, phrase] * 3

        dialog.run.return_value = gtk.ResponseType.CANCEL
        self.assertIsNone(view.confirm_swap(object(), gtk, EVIDENCE))
        phrase.get_text.assert_not_called()
        dialog.set_default_response.assert_called_with(gtk.ResponseType.CANCEL)
        dialog.run.return_value = gtk.ResponseType.OK
        confirmation.get_text.return_value = APPROVAL.lower()
        with self.assertRaisesRegex(ValueError, "approval phrase"):
            view.confirm_swap(object(), gtk, EVIDENCE)

        confirmation.get_text.return_value = APPROVAL
        packet = view.confirm_swap(object(), gtk, EVIDENCE)
        self.assertIsInstance(packet, bytearray)
        envelope, secret = packet.split(b"\n", 1)
        self.assertEqual(json.loads(envelope), {"evidence": EVIDENCE, "consent": APPROVAL})
        self.assertEqual(secret, PASSPHRASE.encode())
        self.assertIs(gtk.Entry.call_args.kwargs["visibility"], False)
        confirmation.set_text.assert_called_with("")
        phrase.set_text.assert_called_with("")
        view.wipe(packet)
        self.assertFalse(any(packet))

    def test_transaction_bridge_keeps_secret_off_argv_and_environment(self):
        data = {"kind": "nogra_native_treasury_submission_v1", "status": "UNKNOWN",
                "evidence_sha256": EVIDENCE_ID, "transaction_id": "0.0.900001@1800000000.000000000"}
        packet = bytearray(PASSPHRASE.encode())
        result = Mock(returncode=0, stdout=json.dumps(data).encode())
        with (patch.object(view.subprocess, "run", return_value=result) as process,
              patch.dict(os.environ, {"NODE_OPTIONS": "--inspect", "XDG_STATE_HOME": "/tmp/nogra-treasury-fixture"})):
            self.assertEqual(view.transaction_call("execute", packet), data)
            args, kw = process.call_args
            self.assertEqual(args[0][2:], ["execute"])
            self.assertIs(kw["input"], packet)
            self.assertNotIn(PASSPHRASE, repr((args, kw["env"])))
            self.assertEqual(set(kw["env"]), {"HOME", "XDG_STATE_HOME"})
            self.assertEqual(kw["stderr"], subprocess.DEVNULL)
            result.stdout = b'{"error":"decision_already_used"}'
            result.returncode = 2
            with self.assertRaisesRegex(ValueError, "Check its receipt"):
                view.transaction_call("execute", packet)
            with self.assertRaisesRegex(ValueError, "Invalid Treasury request"):
                view.transaction_call("receipt", evidence_id="../state")


if __name__ == "__main__":
    unittest.main()
