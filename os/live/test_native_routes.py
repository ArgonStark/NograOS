from copy import deepcopy
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import native_routes as routes


PROOF = Path(__file__).resolve().parents[2] / "packages/provider-discovery/samples/nograos-eth-proof.json"


class NativeRoutesTest(unittest.TestCase):
    def setUp(self):
        self.gtk = Mock()
        self.gtk.ResponseType.CLOSE = -7
        self.gio = Mock()
        self.glib = SimpleNamespace(Error=type("GioError", (Exception,), {}))
        self.parent = object()

    def open(self, route):
        with patch.object(routes, "brand_mark"), patch.object(routes, "style_window"), patch.object(
                routes, "add_local_wallet") as local_wallet:
            routes.open_route(route, self.parent, self.gtk, self.gio, self.glib)
            self.assertEqual(local_wallet.call_count, int(route == "wallet"))

    def test_market_click_launches_the_installed_app(self):
        target = self.gio.DesktopAppInfo.new.return_value
        target.launch.return_value = True
        self.open("market")
        self.gio.DesktopAppInfo.new.assert_called_once_with("nogra-market.desktop")
        target.launch.assert_called_once_with([], None)
        self.gtk.Dialog.assert_not_called()
        self.gio.AppInfo.launch_default_for_uri.assert_not_called()

    def test_unavailable_market_offers_web_only_after_explicit_action(self):
        self.gio.DesktopAppInfo.new.side_effect = TypeError
        self.open("market")
        self.gtk.Dialog.assert_called_once()
        dialog = self.gtk.Dialog.return_value
        signal, action = dialog.connect.call_args.args
        self.assertEqual(signal, "response")
        self.gio.AppInfo.launch_default_for_uri.assert_not_called()
        action(dialog, self.gtk.ResponseType.CLOSE)
        self.gio.AppInfo.launch_default_for_uri.assert_not_called()
        action(dialog, routes.WEB_RESPONSE)
        self.gio.AppInfo.launch_default_for_uri.assert_called_once_with("https://nograos.com/?view=market", None)

    def test_wallet_and_identity_open_native_without_external_activity(self):
        for route in ("wallet", "identity"):
            with self.subTest(route=route), patch.object(routes, "read_object", return_value={}):
                self.gtk.Dialog.reset_mock()
                self.open(route)
                title = self.gtk.Dialog.call_args.kwargs["title"]
                self.assertEqual(title, f"NograOS {route.capitalize()}")
                dialog = self.gtk.Dialog.return_value
                _, action = dialog.connect.call_args.args
                self.gio.AppInfo.launch_default_for_uri.assert_not_called()
                action(dialog, self.gtk.ResponseType.CLOSE)
                self.gio.AppInfo.launch_default_for_uri.assert_not_called()
        self.gio.DesktopAppInfo.new.assert_not_called()

    def test_wallet_launcher_owns_a_nonmodal_application_window(self):
        app = Mock()
        with patch.object(routes, "read_object", return_value={}), patch.object(routes, "brand_mark"), \
                patch.object(routes, "style_window"), patch.object(routes, "add_local_wallet"):
            routes.open_route("wallet", None, self.gtk, self.gio, self.glib, application=app)
        options = self.gtk.Dialog.call_args.kwargs
        self.assertIsNone(options["transient_for"])
        self.assertFalse(options["modal"])
        app.add_window.assert_called_once_with(self.gtk.Dialog.return_value)
        self.gio.AppInfo.launch_default_for_uri.assert_not_called()

    def test_wallet_distinguishes_testnet_metadata_from_verified_balance(self):
        self.assertEqual(routes.wallet_details({})[:2], ("Wallet account unavailable", []))
        profile = {"schema": "nogra.public-profile.v1", "wallet": {"network": "testnet", "account_id": "0.0.1234"}}
        label, fields, note = routes.wallet_details(profile)
        self.assertEqual(label, "Local configuration")
        self.assertEqual(dict(fields), {"Network": "Hedera Testnet", "Public account": "0.0.1234"})
        self.assertIn("Balance and account ownership have not been verified", note)
        profile["wallet"]["account_id"] = "0x12"
        self.assertEqual(routes.wallet_details(profile)[1], [])

    def test_identity_reads_dated_packaged_evidence(self):
        proof = routes.read_object(PROOF)
        label, fields, _ = routes.identity_details(proof)
        self.assertEqual(label, "Saved Mainnet observation")
        fields = dict(fields)
        self.assertEqual(fields["ENS name"], "nograos.eth")
        self.assertEqual(fields["Block"], proof["onchain"]["block"]["number"])
        self.assertEqual(fields["A2A endpoint"], "Absent at this block")
        invalid = deepcopy(proof)
        invalid["onchain"]["chain"]["chain_id"] = 11155111
        self.assertEqual(routes.identity_details(invalid)[1], [])
        invalid = deepcopy(proof)
        invalid["input"] = "fixture"
        self.assertEqual(routes.identity_details(invalid)[1], [])

    def test_profile_file_ignores_invalid_large_or_non_regular_sources(self):
        with TemporaryDirectory() as work:
            root = Path(work)
            path = root / "public-profile.json"
            self.assertEqual(routes.read_object(path), {})
            path.write_text(json.dumps({"schema": "nogra.public-profile.v1"}))
            self.assertEqual(routes.read_object(path), {"schema": "nogra.public-profile.v1"})
            link = root / "link"
            link.symlink_to(path)
            self.assertEqual(routes.read_object(link), {})
            pipe = root / "pipe"
            os.mkfifo(pipe)
            self.assertEqual(routes.read_object(pipe), {})
            path.write_bytes(b" " * (routes.PROFILE_LIMIT + 1))
            self.assertEqual(routes.read_object(path), {})
            path.write_bytes(b"not-json")
            self.assertEqual(routes.read_object(path), {})

    def test_missions_sidebar_uses_native_route_callback(self):
        source = Path(__file__).with_name("mission_view.py").read_text()
        self.assertNotIn("LinkButton", source)
        self.assertIn("open_route(selected, window, Gtk, Gio, GLib)", source)


if __name__ == "__main__":
    unittest.main()
