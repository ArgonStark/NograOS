"""Private host adapter for one diskless RC9 QEMU instance."""
import hashlib
import json
from pathlib import Path
import socket
import subprocess
import tempfile


ACTIONS = frozenset({"mission", "graph", "economic"})
VIEWS = ACTIONS | {"desktop"}


def verb(run, key, timeout=4):
    if key not in ACTIONS | {"ready"}:
        raise ValueError("Invalid action.")
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(timeout)
        stream.connect(str(run/"verbs"))
        stream.sendall(key.encode("ascii") + b"\n")
        with stream.makefile("rb") as reader:
            answer = reader.readline(32).decode("ascii").strip()
    if answer not in VIEWS:
        raise ValueError("Guest is unavailable.")
    return answer


def monitor(run, command):
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(3)
        stream.connect(str(run/"qmp"))
        with stream.makefile("rwb") as channel:
            if "QMP" not in json.loads(channel.readline(8192)):
                raise ValueError("Guest display unavailable.")
            for cmd in ({"execute":"qmp_capabilities"}, command):
                channel.write(json.dumps(cmd).encode()+b"\n")
                channel.flush()
                while True:
                    line = channel.readline(8192)
                    if not line:
                        raise ValueError("Guest display disconnected.")
                    reply = json.loads(line)
                    if "event" in reply:
                        continue
                    if "return" not in reply:
                        raise ValueError("Guest display unavailable.")
                    break


def dismiss_boot_overview(run):
    monitor(run, {"execute":"send-key","arguments":{"keys":[{"type":"qcode","data":"esc"}]}})


def frame(run):
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
    with tempfile.NamedTemporaryFile(dir=run,suffix=".ppm") as temp:
        monitor(run, {"execute":"screendump","arguments":{"filename":temp.name}})
        img = GdkPixbuf.Pixbuf.new_from_file_at_scale(temp.name, 1152, 768, True)
        ok, data = img.save_to_bufferv("jpeg", ["quality"], ["78"])
        if not ok or not 1 <= len(data) <= 1024 * 1024:
            raise ValueError("Guest returned an invalid display frame.")
        return bytes(data), hashlib.sha256(data).hexdigest()


class Machine:
    def __init__(self, boot_image, runtime):
        self.temp = tempfile.TemporaryDirectory(prefix="vm-", dir=runtime)
        self.run = Path(self.temp.name)
        try:
            self.process = subprocess.Popen([Path(__file__).with_name("boot.sh"), boot_image, self.run],
                                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        except Exception:
            self.temp.cleanup()
            raise

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=6)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.temp.cleanup()
