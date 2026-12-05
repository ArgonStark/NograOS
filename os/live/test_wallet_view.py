"""Synthetic passphrase and isolated native-wallet acceptance tests."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import wallet_view as view


BRIDGE = Path(__file__).resolve().parents[2] / "apps/mission-control/native-dist/native-wallet.mjs"
NODE = shutil.which("node")
PASSPHRASE = b"test fixture passphrase"
ADDRESS = "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf"


class WalletViewTests(unittest.TestCase):
    def test_create_sends_only_bounded_stdin_and_rejects_nonpublic_output(self):
        data = {"state": "local_unfunded", "address": ADDRESS, "authenticated": True}
        result = Mock(returncode=0, stdout=json.dumps(data).encode())
        secret = bytearray(PASSPHRASE)
        with patch.object(view.subprocess, "run", return_value=result) as process, patch.dict(
                os.environ, {"NODE_OPTIONS": "--inspect", "XDG_STATE_HOME": "/tmp/nogra-wallet-fixture"}):
            self.assertEqual(view.wallet_call("create", secret), data)
            args, kw = process.call_args
            self.assertEqual(args, ([view.NODE, str(view.WALLET_BRIDGE), "create"],))
            self.assertIs(kw["input"], secret)
            self.assertEqual(kw["stderr"], subprocess.DEVNULL)
            self.assertEqual(set(kw["env"]), {"HOME", "XDG_STATE_HOME"})
            self.assertNotIn(PASSPHRASE.decode(), repr((args, kw["env"])))
            result.stdout = json.dumps({**data, "private_key": PASSPHRASE.decode()}).encode()
            self.assertEqual(view.wallet_call("create", secret), {"state": "unavailable"})
            result.stdout = b'{"state":"live_session"}'
            self.assertEqual(view.wallet_call("inspect"), {"state": "live_session"})
            self.assertEqual(view.wallet_call("create", secret), {"state": "live_session"})
            process.reset_mock()
            for bad in (bytearray(b"short"), bytearray(1025), PASSPHRASE):
                with self.assertRaises(ValueError):
                    view.wallet_call("create", bad)
            with self.assertRaises(ValueError):
                view.wallet_call("inspect", secret)
            process.assert_not_called()

    def test_passphrase_confirmation_requires_explicit_ok_matches_and_clears_entries(self):
        gtk = Mock()
        gtk.ResponseType.OK = -5
        gtk.ResponseType.CANCEL = -6
        dialog = gtk.Dialog.return_value
        first, again = Mock(), Mock()
        first.get_text.return_value = again.get_text.return_value = PASSPHRASE.decode()
        gtk.Entry.side_effect = [first, again, first, again, first, again]

        dialog.run.return_value = gtk.ResponseType.CANCEL
        self.assertIsNone(view.confirm_create(object(), gtk))
        first.get_text.assert_not_called()
        again.get_text.assert_not_called()
        dialog.set_default_response.assert_called_with(gtk.ResponseType.CANCEL)

        dialog.run.return_value = gtk.ResponseType.OK
        self.assertEqual(view.confirm_create(object(), gtk), bytearray(PASSPHRASE))
        for args in gtk.Entry.call_args_list:
            self.assertIs(args.kwargs["visibility"], False)
            self.assertIs(args.kwargs["input_purpose"], gtk.InputPurpose.PASSWORD)

        again.get_text.return_value = "Does not match"
        with self.assertRaisesRegex(ValueError, "must match"):
            view.confirm_create(object(), gtk)
        first.set_text.assert_called_with("")
        again.set_text.assert_called_with("")


@unittest.skipUnless(NODE and BRIDGE.is_file(), "build the native Wallet bundle and make Node available")
class BundledWalletTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory(dir="/tmp"))
        self.root = Path(root).resolve()
        self.state = self.root / "state"
        self.store = self.state / "nograos/wallet/owner.encrypted.json"
        self.enterContext(patch.dict(os.environ, {"XDG_STATE_HOME": str(self.state)}))
        self.enterContext(patch.object(view, "WALLET_BRIDGE", BRIDGE))
        self.enterContext(patch.object(view, "NODE", NODE))

    def test_real_private_encryption_public_address_and_no_overwrite(self):
        self.assertEqual(view.wallet_call("inspect"), {"state": "absent"})
        self.assertFalse(self.state.exists())
        created = view.wallet_call("create", bytearray(PASSPHRASE))
        self.assertEqual(created["state"], "local_unfunded")
        self.assertTrue(created["authenticated"])
        self.assertRegex(created["address"], view.ADDRESS)
        before = self.store.read_bytes(), self.store.stat().st_mtime_ns
        self.assertNotIn(PASSPHRASE, before[0])
        self.assertEqual(stat.S_IMODE(self.store.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.store.parent.stat().st_mode), 0o700)
        self.assertEqual(view.wallet_call("inspect"), {**created, "authenticated": False})
        self.assertEqual(view.wallet_call("create", bytearray(b"another synthetic passphrase")), {"state": "unavailable"})
        self.assertEqual(before, (self.store.read_bytes(), self.store.stat().st_mtime_ns))
        self.assertEqual(list(self.store.parent.iterdir()), [self.store])

    def test_known_compressed_key_derives_checked_address_and_marks_metadata_unauthenticated(self):
        # A synthetic v1 header carrying the well-known secp256k1 base point. The ciphertext is a fixture.
        self.store.parent.mkdir(parents=True, mode=0o700)
        import base64

        def encoded(length):
            return base64.urlsafe_b64encode(bytes(length)).decode().rstrip("=")

        self.store.write_text(json.dumps({
            "format": "nograos-owner-wallet", "version": 1, "kdf": "scrypt", "n": 2**15, "r": 8, "p": 1,
            "salt": encoded(32), "nonce": encoded(12), "tag": encoded(16), "ciphertext": encoded(32),
            "public_key": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
            "created_at": "2026-01-01T00:00:00.000Z",
        }))
        self.store.chmod(0o600)
        self.assertEqual(view.wallet_call("inspect"), {"state": "local_unfunded", "address": ADDRESS, "authenticated": False})

    def test_symlinked_state_cannot_create_or_inspect_another_path(self):
        other = self.root / "other"
        other.mkdir(mode=0o700)
        self.state.symlink_to(other, target_is_directory=True)
        self.assertEqual(view.wallet_call("inspect"), {"state": "unavailable"})
        self.assertEqual(view.wallet_call("create", bytearray(PASSPHRASE)), {"state": "unavailable"})
        self.assertEqual(list(other.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
