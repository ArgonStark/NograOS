import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('stage_web_dist', Path(__file__).with_name('stage-web-dist.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RecordingAssetsTests(unittest.TestCase):
    def test_only_exact_manifest_screenshot_bytes_can_enter_the_image(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            source, dist, target = (root / name for name in ('source', 'dist', 'target'))
            images = source / 'apps/mission-control/src/media/native-demo'
            images.mkdir(parents=True)
            (source / 'runtime').mkdir()
            (source / 'runtime/public-contract-files.json').write_text('[]')
            (dist / 'assets').mkdir(parents=True)
            (dist / 'index.html').write_text('fixture')
            frames = []
            for scene in ('running', 'completed'):
                stem = f'gnome-abcdefa-{scene}'
                content = f'PNG bytes fixture for {scene}'.encode()
                (images / f'{stem}.png').write_bytes(content)
                (dist / 'assets' / f'{stem}-WebHash1.png').write_bytes(content)
                frames.append({'file': f'{stem}.png', 'scene': scene, 'sha256': hashlib.sha256(content).hexdigest()})
            (images.parent.parent / 'nativeDemoCapture.json').write_text(json.dumps({
                'source': 'abcdefa' + '1' * 33, 'frames': frames,
            }))

            module.stage(source, dist, target)
            frame = Path('assets/gnome-abcdefa-completed-WebHash1.png')
            self.assertEqual((target / frame).read_bytes(), (dist / frame).read_bytes())
            (dist / frame).write_bytes(b'different bundled bytes')
            with self.assertRaisesRegex(ValueError, 'Unexpected file or directory'):
                module.stage(source, dist, target)
            (images / 'gnome-abcdefa-completed.png').write_bytes(b'different source bytes')
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                module.stage(source, dist, target)


if __name__ == '__main__':
    unittest.main()
