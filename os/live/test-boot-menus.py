#!/usr/bin/env python3
"""Exercise the menu hook on generated path and boot-entry fixtures."""
import importlib.util
from pathlib import Path
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("menus", Path(__file__).with_name("install-boot-menus.py"))
menus = importlib.util.module_from_spec(spec)
spec.loader.exec_module(menus)


def write(root, name, text):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def make_fixture(root):
    write(root, "isolinux/isolinux.cfg", "include menu.cfg\ndefault vesamenu.c32\nprompt 0\ntimeout 0\n")
    write(root, "isolinux/menu.cfg", "menu title Boot menu\ninclude stdmenu.cfg\ninclude live.cfg\ninclude install.cfg\n"
          "menu begin utilities\n\tmenu label Utilities\nmenu end\n")
    write(root, "isolinux/live.cfg",
          "label live-amd64\n\tmenu label ^Live system (amd64)\n\tmenu default\n\tlinux /live/vmlinuz\n"
          "\tinitrd /live/initrd.img\n\tappend boot=live components\n\n"
          "label live-amd64-failsafe\n\tmenu label Live system (amd64 fail-safe mode)\n\tlinux /live/vmlinuz\n"
          "\tinitrd /live/initrd.img\n\tappend boot=live components nomodeset\n")
    write(root, "isolinux/install.cfg",
          "label installstart\n\tmenu label Start ^installer\n\tlinux /install/gtk/vmlinuz\n"
          "\tinitrd /install/gtk/initrd.gz\n\tappend vga=788 --- quiet\n\n"
          "label installspeech\n\tmenu label Start installer with ^speech synthesis\n"
          "\tlinux /install/gtk/vmlinuz\n\tinitrd /install/gtk/initrd.gz\n\tappend speakup.synth=soft --- quiet\n"
          "menu begin textinstall\n\tlabel auto\n\t\tmenu label ^Automated install\n"
          "\t\tlinux /install/vmlinuz\n\t\tinitrd /install/initrd.gz\n\t\tappend auto=true priority=critical\n"
          "\tlabel textinstall\n\t\tmenu label ^Text installer\n"
          "\t\tlinux /install/vmlinuz\n\t\tinitrd /install/initrd.gz\n\t\tappend --- quiet\nmenu end\n")
    write(root, "boot/grub/config.cfg", "set default=0\nsource /boot/grub/theme.cfg\n")
    write(root, "boot/grub/live-theme/theme.txt", 'title-text: ""\n')
    write(root, "boot/grub/grub.cfg", 'source /boot/grub/config.cfg\n\n# Live boot\n'
          'menuentry "Live system (amd64)" --hotkey=l {\n\tlinux\t/live/vmlinuz boot=live components\n'
          '\tinitrd\t/live/initrd.img\n}\n'
          'menuentry "Live system (amd64 fail-safe mode)" {\n\tlinux\t/live/vmlinuz boot=live components nomodeset\n'
          '\tinitrd\t/live/initrd.img\n}\n'
          'if true; then\n\nsource\t/boot/grub/install_start.cfg\n\n'
          "submenu 'Advanced install options ...' --hotkey=a {\n\tsource /boot/grub/install.cfg\n}\nfi\n")
    write(root, "boot/grub/install_start.cfg",
          "menuentry 'Start installer' --hotkey=i {\n\tlinux\t/install/gtk/vmlinuz vga=788 --- quiet\n"
          "\tinitrd\t/install/gtk/initrd.gz\n}\n")
    write(root, "boot/grub/install.cfg", "submenu 'Text installer ...' {\n"
          "\tmenuentry 'Automated install' {\n\t\tlinux\t/install/vmlinuz auto=true priority=critical\n"
          "\t\tinitrd\t/install/initrd.gz\n\t}\n"
          "\tmenuentry 'Rescue mode' {\n\t\tlinux\t/install/vmlinuz rescue/enable=true\n"
          "\t\tinitrd\t/install/initrd.gz\n\t}\n}\n")
    for path in ("live/vmlinuz", "live/initrd.img", "install/gtk/vmlinuz", "install/gtk/initrd.gz"):
        write(root, path, "fixture")


class BootMenus(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "binary"
        make_fixture(self.root)
        menus.switch_labels(self.root)

    def test_keeps_manual_accessibility_choices(self):
        menus.verify(self.root)
        bios = (self.root / "isolinux/install.cfg").read_text()
        grub = (self.root / "boot/grub/install.cfg").read_text()
        self.assertIn("speech synthesis", bios)
        self.assertIn("Text installer", bios)
        self.assertIn("Rescue mode", grub)
        for text in (bios, grub):
            self.assertNotIn("Automated install", text)

    def expect_failure(self, name, old, new, diagnostic):
        original = (self.root / name).read_text()
        self.assertIn(old, original)
        write(self.root, name, original.replace(old, new))
        with self.assertRaisesRegex(ValueError, diagnostic):
            menus.verify(self.root)

    def test_bios_manual_installer_cannot_be_default(self):
        self.expect_failure("isolinux/install.cfg", "label installstart\n", "label installstart\n\tmenu default\n",
                            "Unexpected default entry")

    def test_uefi_manual_installer_cannot_be_default(self):
        self.expect_failure("boot/grub/config.cfg", "set default=0", "set default=2", "Unexpected UEFI default")

    def test_safe_choice_needs_nomodeset(self):
        self.expect_failure("boot/grub/grub.cfg", " nomodeset", "", "Wrong safe graphics parameters")

    def test_uefi_manual_installer_must_be_reachable(self):
        self.expect_failure("boot/grub/grub.cfg", "if true;", "if false;", "manual installer is not enabled")

    def test_bios_manual_installer_must_be_reachable(self):
        self.expect_failure("isolinux/menu.cfg", "include install.cfg", "# include install.cfg", "first BIOS menu")

    def test_preseed_arguments_are_rejected(self):
        self.expect_failure("boot/grub/install_start.cfg", "vga=788", "vga=788 preseed/file=/cdrom/test.cfg",
                            "Unattended installer options")

    def test_installer_initrd_must_exist(self):
        (self.root / "install/gtk/initrd.gz").unlink()
        with self.assertRaisesRegex(ValueError, "Missing or unexpected boot payload"):
            menus.verify(self.root)


if __name__ == "__main__":
    unittest.main()
