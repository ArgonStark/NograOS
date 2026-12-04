"""Exercise the GNOME Agent Terminal entry from a staged live filesystem."""
import configparser
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shlex
import sqlite3
import subprocess
import tempfile
import threading


def check_private_inputs(src):
    with tempfile.TemporaryDirectory() as work:
        scratch = Path(work)
        dist, stage = scratch / 'dist', scratch / 'stage'
        (dist / 'assets').mkdir(parents=True)
        (dist / 'index.html').write_text('<html></html>')
        private = scratch / 'outside'
        private.write_text('fixture only')
        for name in ['.env', 'assets/missions.sqlite3', 'assets/linked-12345678.js']:
            entry = dist / name
            if name.endswith('.js'):
                entry.symlink_to(private)
            else:
                entry.write_bytes(b'private fixture')
            attempt = subprocess.run([src / 'os/live/install-mission-control.sh', src, stage, dist],
                                     text=True, capture_output=True)
            assert attempt.returncode != 0 and name in attempt.stderr
            assert not any(path.is_file() or path.is_symlink() for path in stage.rglob('*'))
            entry.unlink()


def check_agent(root, *, check_local_model=False):
    entry = configparser.ConfigParser(interpolation=None)
    entry.read(root / "usr/share/applications/nogra-agent-terminal.desktop")
    desktop = entry['Desktop Entry']
    assert desktop['Type'] == 'Application' and desktop.getboolean('Terminal')
    command, = shlex.split(desktop['Exec'])
    assert command == '/usr/local/bin/nogra-agent'
    executable = root / command.lstrip('/')
    lib = root / 'usr/local/lib/nogra'
    assert executable.resolve(strict=True) == lib / 'agent_terminal.py' and os.access(executable, os.X_OK)
    assert (lib / 'capacity.py').is_file() and not (lib / 'capacity.py').is_symlink()
    observed = []

    class Planner(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            observed.append((self.path, None, None))
            data = json.dumps({'data': [{'id': 'release-fixture'}]}).encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            observed.append((self.path, body['model'], body['messages'][-1]['content']))
            content = json.dumps({'tasks': ['disk']})
            data = json.dumps({'choices': [{'finish_reason': 'stop', 'message': {'content': content}}]}).encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with tempfile.TemporaryDirectory() as home:
        state = Path(home) / 'state'
        env = {'PATH': os.environ['PATH'], 'HOME': home, 'XDG_STATE_HOME': str(state),
               'PYTHONDONTWRITEBYTECODE': '1', 'NOGRA_AGENT_MODEL': 'release-fixture'}
        question = 'How much root disk space is available?'

        def launch(port, text):
            return subprocess.run([executable], input=text + '\n/quit\n', text=True, capture_output=True,
                                  check=True, timeout=40, env=dict(env, NOGRA_AGENT_MODEL_PORT=str(port)), cwd=home).stdout

        # Reserve one loopback port and start listening only after observing the offline launch.
        with HTTPServer(('127.0.0.1', 0), Planner, bind_and_activate=False) as server:
            server.server_bind()
            status = launch(server.server_port, '/status')
            assert 'Local planner unavailable' in status and 'release-fixture' in status and not state.exists()
            output = launch(server.server_port, question)
            assert 'Mission 1 · failed' in output and f'127.0.0.1:{server.server_port}' in output
            assert 'Start your local llama.cpp server' in output and 'release-fixture' in output
            server.server_activate()
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                status = launch(server.server_port, '/status')
                assert 'lists the configured model "release-fixture"' in status
                output = launch(server.server_port, question)
            finally:
                server.shutdown()
                thread.join()
        assert observed == [('/v1/models', None, None), ('/v1/chat/completions', 'release-fixture', question)]
        assert 'Mission 2 · completed' in output and 'Root disk (/)' in output
        dbfile = state / 'nograos/agent-terminal/missions.sqlite3'
        assert dbfile.stat().st_mode & 0o077 == 0 and dbfile.parent.stat().st_mode & 0o077 == 0
        before = (dbfile.read_bytes(), dbfile.stat().st_mtime_ns)
        recalled = launch('unconfigured', '/recall completed')
        assert 'Mission 2 · completed' in recalled and 'Mission 1 · failed' not in recalled
        assert 'Root disk (/)' in recalled and (dbfile.read_bytes(), dbfile.stat().st_mtime_ns) == before
        with closing(sqlite3.connect(dbfile.as_uri() + '?mode=ro', uri=True)) as db:
            rows = db.execute('SELECT mission_id,tool,reading FROM subtasks').fetchall()
            assert len(rows) == 1 and rows[0][:2] == (2, 'disk') and json.loads(rows[0][2])['total_bytes'] > 0
    assert not list(root.rglob('missions.sqlite3'))
    print('Staged GNOME terminal recorded a closed planner and completed a disk check with the local API fixture.')
    if check_local_model:
        # Only the explicit release flag contacts the operator's configured loopback server.
        with tempfile.TemporaryDirectory() as home:
            config = {k: os.environ[k] for k in ('NOGRA_AGENT_MODEL', 'NOGRA_AGENT_MODEL_PORT') if k in os.environ}
            live_env = dict(config, PATH=os.environ['PATH'], HOME=home, XDG_STATE_HOME=home, PYTHONDONTWRITEBYTECODE='1')
            result = subprocess.run([executable, 'run', question], capture_output=True, text=True, timeout=40,
                                    env=live_env, cwd=home)
            if result.returncode or 'Root disk (/)' not in result.stdout or 'Linux memory' in result.stdout:
                raise SystemExit('Configured Agent Terminal model check failed.\n' + result.stdout + result.stderr)
            print('Configured loopback model completed the staged disk check.')
