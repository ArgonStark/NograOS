import json
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import ens_registration_view as ens
import native_routes


NAME = "owner-example.eth"
OWNER = "0x" + "3" * 40


def report(now):
    return {
        "name": NAME, "owner": OWNER, "state": "available", "chain_id": 1, "registrar": ens.REGISTRAR,
        "payment_token": ens.USDC, "payment_decimals": 6, "duration_seconds": "31536000",
        "price": {"base": "8000000", "premium": "1234567", "total": "9234567"},
        "block": "24500000", "block_hash": "0x" + "1" * 64, "valid_until_unix_s": str(now + 100),
        "minimum_commitment_age_seconds": "60", "maximum_commitment_age_seconds": "86400",
    }


class EnsRegistrationViewTest(unittest.TestCase):
    def test_public_only_bridge_request_and_precise_display(self):
        response = report(int(time.time()))
        with patch.object(ens.subprocess, "run", return_value=SimpleNamespace(
                returncode=0, stdout=json.dumps(response).encode())) as run:
            result = ens.preflight_call(NAME, OWNER, 1)
        self.assertEqual(result, response)
        self.assertEqual(run.call_args.args[0], [ens.NODE, str(ens.BRIDGE)])
        self.assertEqual(json.loads(run.call_args.kwargs["input"]), {"name": NAME, "owner": OWNER, "years": 1})
        self.assertEqual(run.call_args.kwargs["stderr"], ens.subprocess.DEVNULL)
        text = ens.result_text(result)
        self.assertIn("9.234567 USDC", text)
        self.assertIn("At least 60 seconds and before 86400 seconds", text)

    def test_wrong_recipient_chain_or_expired_quote_cannot_display_ready(self):
        for edit in ({"owner": "0x" + "4" * 40}, {"chain_id": True}, {"chain_id": 11155111},
                     {"valid_until_unix_s": "1000"}, {"payment_decimals": 18}):
            with self.subTest(edit=edit):
                result = ens.checked_result({**report(1000), **edit}, NAME, OWNER, 1, 1000)
                self.assertIn("error", result)

    def test_invalid_owner_and_term_do_not_start_bridge(self):
        with patch.object(ens.subprocess, "run") as run:
            self.assertEqual(ens.preflight_call(NAME, "0x" + "0" * 40, 1), {"error": "invalid_owner"})
            self.assertEqual(ens.preflight_call(NAME, OWNER, 21), {"error": "invalid_term"})
        run.assert_not_called()

    def test_identity_adds_native_preflight_without_opening_browser(self):
        gtk, gio, glib = Mock(), Mock(), Mock()
        add = Mock()
        with patch.multiple(native_routes, add_ens_registration=add, brand_mark=Mock(), style_window=Mock()):
            native_routes.open_route("identity", object(), gtk, gio, glib)
            add.assert_called_once()
            gio.AppInfo.launch_default_for_uri.assert_not_called()


if __name__ == "__main__":
    unittest.main()
