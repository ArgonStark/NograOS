"""Check the staged GNOME chrome and connector geometry without a display server."""
import configparser
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest

from mission_view import graph_connectors


ROOT = Path(__file__).resolve().parents[2]


class DesktopStudioTests(unittest.TestCase):
    def test_graph_paths_join_real_left_and_right_edges(self):
        start = (0, 20, 40, 20)
        children = [(70, 0, 66, 20), (70, 40, 66, 20)]
        result = (166, 20, 40, 20)
        paths = graph_connectors(start, children, result)
        self.assertEqual(len(paths), 4)
        self.assertEqual(paths[0], ((40, 30), (55, 30), (55, 10), (70, 10)))
        self.assertEqual(paths[1], ((136, 10), (151, 10), (151, 30), (166, 30)))
        self.assertEqual(paths[2][-1], (70, 50))
        self.assertEqual(paths[3][0], (136, 50))
        self.assertEqual(graph_connectors(start, [], result), [])

    def test_shell_extension_stages_with_matching_vendor_default(self):
        uuid = "nogra-shell@nograos.com"
        with TemporaryDirectory() as work:
            stage = Path(work)
            subprocess.run([ROOT / "os/live/install-desktop-defaults.sh", ROOT, stage], check=True)
            share = stage / "includes.chroot/usr/share"
            installed = share / "gnome-shell/extensions" / uuid
            metadata = json.loads((installed / "metadata.json").read_text())
            self.assertEqual(metadata["uuid"], uuid)
            self.assertIn("48", metadata["shell-version"])
            css = (installed / "stylesheet.css").read_text()
            self.assertIn("#panel .panel-button", css)
            self.assertIn("#dashtodockContainer #dash .dash-background", css)
            settings = configparser.ConfigParser()
            settings.read(share / "glib-2.0/schemas/99_nogra.gschema.override")
            self.assertIn(uuid, settings["org.gnome.shell"]["enabled-extensions"])
            self.assertIn("dash-to-dock@", settings["org.gnome.shell"]["enabled-extensions"])
            self.assertIn("nogra-agent-terminal.desktop", settings["org.gnome.shell"]["favorite-apps"])
            self.assertEqual(settings["org.gnome.shell.extensions.dash-to-dock"]["dock-position"], "'LEFT'")
            self.assertIn("Inter", settings["org.gnome.desktop.interface"]["font-name"])


if __name__ == "__main__":
    unittest.main()
