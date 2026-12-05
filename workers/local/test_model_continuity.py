from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid

import capacity
import mission_rpc
import model_context


UNIT = Path(__file__).resolve().parents[2] / 'os/live/nogra-supervisor@.service'


class ConfigTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.file = self.root / 'weights $x %E "alias" \\ model.gguf'
        self.file.write_bytes(b'local profile fixture')
        self.envfile = self.root / 'config/nograos/model.env'
        measured = {'result':{'model':'nogra-local'}, 'gguf_sha256':hashlib.sha256(self.file.read_bytes()).hexdigest()}
        for p in (patch.dict(os.environ, {'XDG_CONFIG_HOME': str(self.root / 'config')}),
                  patch.object(capacity, 'MODEL_BYTES', self.file.stat().st_size), patch.object(
                      model_context, 'benchmark', return_value=measured)):
            p.start()
            self.addCleanup(p.stop)

    def test_shell_saves_private_configuration_and_does_not_contact_model(self):
        with patch.object(model_context.context_fit, 'request_json', side_effect=AssertionError), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(mission_rpc.cli(['configure-model', str(self.file), '--port', '23456']), 0)
        self.assertEqual(json.loads(out.getvalue()), {'status':'configured', 'alias':'nogra-local', 'port':23456})
        self.assertEqual(stat.S_IMODE(self.envfile.stat().st_mode), 0o600)
        lines = self.envfile.read_text().splitlines()
        self.assertEqual(lines, ['NOGRA_AGENT_GGUF="' + str(self.root) + '/weights $x %E \\"alias\\" \\\\ model.gguf"',
                                'NOGRA_AGENT_MODEL=nogra-local', 'NOGRA_AGENT_MODEL_PORT=23456'])
        self.assertIn('EnvironmentFile=-%E/nograos/model.env', UNIT.read_text().splitlines())

    def test_rejected_selections_preserve_last_complete_file(self):
        model_context.save_configuration(str(self.file), 'nogra-local', 8080)
        expected = self.envfile.read_bytes()
        for path, alias, port in ((str(self.file), 'unknown', 8080), (str(self.file), 'nogra-local', 0),
                                  (str(self.file)+'\nNOGRA_AGENT_MODEL=x', 'nogra-local', 8080),
                                  (str(self.file)+'\uffff','nogra-local',8080), ('relative.gguf','nogra-local',8080), (str(self.root/'gone'), 'nogra-local',8080)):
            with self.subTest(path=path, alias=alias, port=port), self.assertRaises((ValueError, OSError)):
                model_context.save_configuration(path, alias, port)
            self.assertEqual(self.envfile.read_bytes(), expected)
        self.file.write_bytes(b'x'*self.file.stat().st_size)
        with self.assertRaisesRegex(ValueError, 'weights_mismatch'):
            model_context.save_configuration(str(self.file), 'nogra-local', 8080)
        self.assertEqual(self.envfile.read_bytes(), expected)

    def test_owner_can_pin_a_measured_context_and_restore_auto(self):
        with patch.object(model_context.context_fit, 'request_json', side_effect=AssertionError), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(mission_rpc.cli(['configure-model', str(self.file), '--port', '23456', '--context', '8192']), 0)
        self.assertEqual(json.loads(out.getvalue())['context_tokens'], 8192)
        self.assertIn('NOGRA_AGENT_CONTEXT=8192', self.envfile.read_text().splitlines())
        model_context.save_configuration(str(self.file), 'nogra-local', 23456)
        self.assertNotIn('NOGRA_AGENT_CONTEXT', self.envfile.read_text())

    def test_owner_resume_can_outlast_two_pinned_model_stages_and_governor_wait(self):
        line = next(line for line in UNIT.read_text().splitlines() if line.startswith('RuntimeMaxSec='))
        service_seconds = int(line.partition('=')[2])
        peak_model_seconds = json.loads(model_context.BENCHMARK_8K.read_text())['inference_timeout_s']
        self.assertGreater(service_seconds, 2 * peak_model_seconds + mission_rpc.supervisor.mission_governor.WAIT_SECONDS)
        self.assertGreater(mission_rpc.RESUME_RPC_TIMEOUT_S, service_seconds)

    def test_missing_and_special_files_are_reported_on_demand(self):
        with patch.dict(os.environ, {'NOGRA_AGENT_GGUF': str(self.root/'gone')}), patch.object(
                model_context, 'select_context', side_effect=AssertionError):
            self.assertEqual(model_context.owner_status(256)['reason'], 'weights_missing')
        with patch.dict(os.environ, {'NOGRA_AGENT_GGUF': str(self.root)}):
            self.assertEqual(model_context.owner_status(256)['reason'], 'weights_not_regular')

    def test_shared_config_home_rejected(self):
        config = self.root / 'config'
        config.mkdir()
        config.chmod(0o777)
        with self.assertRaisesRegex(ValueError, 'owner-controlled'):
            model_context.save_configuration(str(self.file), 'nogra-local', 8080)
        self.assertFalse(self.envfile.exists())

    def test_no_follow_for_profile_destination(self):
        self.envfile.parent.mkdir(parents=True)
        other = self.root/'unrelated'
        other.write_text('keep')
        self.envfile.symlink_to(other)
        with self.assertRaises(ValueError):
            model_context.save_configuration(str(self.file), 'nogra-local', 8080)
        self.assertEqual(other.read_text(), 'keep')


@unittest.skipUnless(os.environ.get('NOGRA_CONTINUITY_SMOKE') == '1', 'opt-in transient Linux user service and pinned model')
class ServiceRestartTests(unittest.TestCase):
    def test_reload_and_mission_from_native_user_service(self):
        weights = os.environ['NOGRA_AGENT_GGUF']
        port = int(os.environ.get('NOGRA_AGENT_MODEL_PORT', '8080'))
        shell = str(Path(mission_rpc.__file__).resolve())
        activate = shutil.which('systemd-socket-activate')
        self.assertTrue(activate)
        with tempfile.TemporaryDirectory(dir='/tmp', prefix='nogra-continuity-') as tmp:
            root = Path(tmp)
            runtime = root/'run'
            runtime.mkdir(mode=0o700)
            config = root/'config'
            with patch.dict(os.environ, {'XDG_CONFIG_HOME': str(config)}):
                model_context.save_configuration(weights, 'nogra-local', port)
            file = config/'nograos/model.env'
            unit = 'nogra-model-test-' + uuid.uuid4().hex + '.service'
            sock = runtime/'nogra-supervisor.sock'
            # Run a uniquely named transient service under the real user manager. Its EnvironmentFile
            # is scoped to test XDG_CONFIG_HOME, and the private listener launches the packaged RPC handler.
            command = ['systemd-run', '--user', '--quiet', '--collect', '--service-type=exec', '--unit='+unit,
                       '--property=EnvironmentFile='+str(file), '--property=NoNewPrivileges=yes', '--property=UMask=0177',
                       '-E', 'XDG_STATE_HOME='+str(root/'state'), '-E', 'XDG_RUNTIME_DIR='+str(runtime),
                       '-E', 'NOGRA_AGENT_MODEL=wrong', '-E', 'NOGRA_AGENT_MODEL_PORT=1',
                       '-E', 'NOGRA_AGENT_GGUF=/missing', '--', activate, '--accept', '--inetd', '--listen='+str(sock)]
            for key in ('XDG_STATE_HOME','XDG_RUNTIME_DIR','NOGRA_AGENT_MODEL','NOGRA_AGENT_MODEL_PORT','NOGRA_AGENT_GGUF'):
                command.append('--setenv='+key)
            command += ['--', sys.executable, '-B', shell, '--serve']
            subprocess.run(command, timeout=15, check=True)

            def service(*args):
                return subprocess.check_output(['systemctl','--user',*args,unit], timeout=15, text=True).strip()

            def request(method, **params):
                with patch.dict(os.environ, {'XDG_RUNTIME_DIR': str(runtime)}):
                    return mission_rpc.call(method, **params)

            def ready():
                until = time.monotonic() + 10
                while time.monotonic() < until:
                    try:
                        request('tools.list')
                        break
                    except OSError:
                        time.sleep(.05)
                else:
                    self.fail('Transient private socket failed to accept connections.')
                # The packaging specifies SocketMode=0600; socket-activate creates a socket in this 0700 fixture.
                sock.chmod(0o600)
                return request('model.status')

            try:
                first = ready()
                self.assertEqual(first['status'], 'ready', first)
                invocation = service('show','--property=InvocationID','--value')
                service('restart')
                second = ready()
                self.assertNotEqual(service('show','--property=InvocationID','--value'), invocation)
                self.assertEqual(second['profile_sha256'], first['profile_sha256'])
                mid = request('create', goal='Report only the free space on the root disk.', allow_tools=['disk'])['mission_id']
                result = request('resume', mission_id=mid)
                self.assertEqual(result['status'], 'completed', result['error'])
                child, = result['agents']
                self.assertEqual(child['capabilities'], ['disk'])
                self.assertGreater(child['result']['total_bytes'], 0)
                self.assertEqual(request('get', mission_id=mid), result)
                print(json.dumps({'service_restarted': True, 'mission_id':mid, 'tool':'disk', 'status':result['status'],
                                  'profile_sha256':second['profile_sha256'], 'context_tokens':second['context_tokens']}))
            finally:
                service('stop')
