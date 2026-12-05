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
PUBLIC_KEY = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
ACCOUNT_ID = "0.0.12345"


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

    def test_import_passes_secret_on_stdin_only_and_validates_public_result(self):
        good = {"state": "registered", "address": ADDRESS, "public_key": PUBLIC_KEY,
                "account_id": ACCOUNT_ID, "network": "hedera:mainnet"}
        result = Mock(returncode=0, stdout=json.dumps(good).encode())
        secret = bytearray(PASSPHRASE)
        with patch.object(view.subprocess, "run", return_value=result) as process:
            self.assertEqual(view.wallet_call("import", secret, "/home/o/keys/k.json", ACCOUNT_ID), good)
            args, kw = process.call_args
            self.assertEqual(args[0][2:], ["import", "/home/o/keys/k.json", ACCOUNT_ID])
            self.assertIs(kw["input"], secret)
            self.assertNotIn(PASSPHRASE.decode(), repr(args))
            for data in ({**good, "account_id": "0.0.99"}, {**good, "network": "hedera:testnet"},
                         {**good, "private_key": "00"}, {"state": "account_mismatch", "account_id": "0.0.1"}):
                result.stdout = json.dumps(data).encode()
                self.assertEqual(view.wallet_call("import", secret, "/k.json", ACCOUNT_ID), {"state": "unavailable"})
            for data in ({"state": "rejected"}, {"state": "exists"}, {"state": "live_session"},
                         {"state": "account_mismatch", "account_id": ACCOUNT_ID},
                         {"state": "account_unavailable", "account_id": ACCOUNT_ID}):
                result.stdout = json.dumps(data).encode()
                self.assertEqual(view.wallet_call("import", secret, "/k.json", ACCOUNT_ID), data)
            process.reset_mock()
            for source, account, bad in (("rel/k.json", ACCOUNT_ID, secret), ("/k.json", "0.0.0", secret),
                                         ("/k.json", "0.0.01", secret), ("/k.json", ACCOUNT_ID, bytearray(b"short")),
                                         ("/k\x00.json", ACCOUNT_ID, secret)):
                with self.assertRaises(ValueError):
                    view.wallet_call("import", bad, source, account)
            with self.assertRaises(ValueError):
                view.wallet_call("create", secret, "/k.json", ACCOUNT_ID)
            process.assert_not_called()

    def test_import_dialog_masks_only_passphrase_and_clears_fields(self):
        gtk = Mock()
        gtk.ResponseType.OK = -5
        dialog = gtk.Dialog.return_value
        dialog.run.return_value = gtk.ResponseType.OK
        path, account, phrase = Mock(), Mock(), Mock()
        path.get_text.return_value = "/home/o/keys/k.json"
        account.get_text.return_value = ACCOUNT_ID
        phrase.get_text.return_value = PASSPHRASE.decode()
        gtk.Entry.side_effect = [path, account, phrase, path, account, phrase]
        self.assertEqual(view.confirm_import(object(), gtk), ("/home/o/keys/k.json", ACCOUNT_ID, bytearray(PASSPHRASE)))
        masks = [c.kwargs["visibility"] for c in gtk.Entry.call_args_list]
        self.assertEqual(masks, [True, True, False])
        account.get_text.return_value = "0.0.x"
        with self.assertRaisesRegex(ValueError, "canonical"):
            view.confirm_import(object(), gtk)
        for entry in (path, account, phrase):
            entry.set_text.assert_called_with("")


    def test_attach_dialog_masks_key_and_both_passphrases(self):
        gtk = Mock()
        gtk.ResponseType.OK = -5
        gtk.Dialog.return_value.run.return_value = gtk.ResponseType.OK
        key, account, phrase, repeat = Mock(), Mock(), Mock(), Mock()
        synthetic = "0" * 63 + "1"
        key.get_text.return_value = "0x" + synthetic
        account.get_text.return_value = ACCOUNT_ID
        phrase.get_text.return_value = repeat.get_text.return_value = PASSPHRASE.decode()
        gtk.Entry.side_effect = [key, account, phrase, repeat]
        self.assertEqual(view.confirm_import(object(), gtk, raw_key=True),
                         (None, ACCOUNT_ID, bytearray(synthetic.encode() + PASSPHRASE)))
        self.assertEqual([call.kwargs["visibility"] for call in gtk.Entry.call_args_list],
                         [False, True, False, False])
        for entry in (key, account, phrase, repeat):
            entry.set_text.assert_called_with("")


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

    def test_import_refuses_wrong_passphrase_without_writing(self):
        view.wallet_call("create", bytearray(PASSPHRASE))
        keys = self.root / "keys"
        keys.mkdir(mode=0o700)
        source = keys / "k.json"
        source.write_bytes(self.store.read_bytes())
        source.chmod(0o600)
        before = self.store.read_bytes()
        self.assertEqual(view.wallet_call("import", bytearray(b"wrong synthetic passphrase"), str(source), ACCOUNT_ID),
                         {"state": "rejected"})
        self.assertEqual(before, self.store.read_bytes())
        self.assertEqual(list(self.store.parent.iterdir()), [self.store])

    def test_raw_attachment_persists_without_replacing_evm_vault(self):
        created = view.wallet_call("create", bytearray(PASSPHRASE))
        self.assertTrue(created["authenticated"])
        before = self.store.read_bytes()
        fixture = self.root / "mirror.mjs"
        fixture.write_text(f"""
globalThis.fetch = async (request) => {{
  const expected = '/api/v1/accounts/{ACCOUNT_ID}?transactions=false';
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname + url.search !== expected) return new Response(null, {{status: 400}});
  return Response.json({{
    account: '{ACCOUNT_ID}', deleted: false, key: {{_type: 'ECDSA_SECP256K1', key: '{PUBLIC_KEY}'}}
  }});
}};
""")
        synthetic = b"0" * 63 + b"1"
        def attach(raw):
            return json.loads(subprocess.run(
                [NODE, "--import", str(fixture), str(BRIDGE), "attach", ACCOUNT_ID],
                input=raw + PASSPHRASE, capture_output=True, check=True, timeout=15,
                env={"HOME": str(self.root), "XDG_STATE_HOME": str(self.state)}).stdout)

        self.assertEqual(attach(b"0" * 63 + b"2"), {"state": "account_mismatch", "account_id": ACCOUNT_ID})
        self.assertEqual(list(self.store.parent.iterdir()), [self.store])
        registered = attach(synthetic)
        self.assertEqual(registered, {"state": "registered", "address": ADDRESS, "public_key": PUBLIC_KEY,
                                      "account_id": ACCOUNT_ID, "network": "hedera:mainnet"})
        self.assertEqual(view.wallet_call("inspect"), {**registered, "state": "attached_locked"})
        attached = self.store.parent / f"hedera-{ACCOUNT_ID}.encrypted.json"
        self.assertEqual(stat.S_IMODE(attached.stat().st_mode), 0o600)
        self.assertNotIn(synthetic, attached.read_bytes())
        self.assertEqual(self.store.read_bytes(), before)
        self.assertEqual(attach(synthetic), {"state": "exists"})


if __name__ == "__main__":
    unittest.main()
