import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import tarfile
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('brightness_setup', Path(__file__).with_name('brightness.py'))
brightness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(brightness)


class BrightnessSetupTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.profile = self.root / 'installed/private/brightness.json'
        self.source = self.root / 'old-pi.brightness-profile.json'
        self.token = 'a' * 64
        self.source.write_text(json.dumps({'host': '192.168.68.58', 'token': self.token,
                                          'ssid': 'old network', 'password': 'do not copy'}))
        mock = patch.object(brightness, 'PROFILE', self.profile)
        mock.start()
        self.addCleanup(mock.stop)

    def test_replacement_pi_preserves_token_and_discovers_current_ip(self):
        with patch.object(brightness, 'controller_status', return_value={'ok': True}) as status:
            self.assertEqual(brightness.setup(self.source), {'ok': True})
        expected = {'host': 'cn5-brightness.local', 'token': self.token}
        self.assertEqual(json.loads(self.profile.read_text()), expected)
        self.assertEqual(self.profile.stat().st_mode & 0o777, 0o600)
        status.assert_called_once_with(expected)

    def test_offline_controller_keeps_profile_for_later_reconnection(self):
        with patch.object(brightness, 'controller_status', side_effect=OSError('offline')):
            with self.assertRaises(OSError):
                brightness.setup(self.source)
        self.assertEqual(json.loads(self.profile.read_text())['token'], self.token)

    def test_bad_import_does_not_overwrite_installed_credentials(self):
        brightness.write_private(self.profile, {'host': brightness.HOST, 'token': self.token})
        self.source.write_text(json.dumps({'token': 'invalid'}))
        with self.assertRaises(ValueError), patch.object(brightness, 'controller_status') as request:
            brightness.setup(self.source)
        request.assert_not_called()
        self.assertEqual(json.loads(self.profile.read_text())['token'], self.token)

    def test_export_has_no_wifi_password_and_does_not_contact_controller(self):
        brightness.write_private(self.profile, {'host': brightness.HOST, 'token': self.token})
        output = self.root / 'backup/clock.brightness-profile.json'
        with patch.object(brightness, 'controller_status') as request, \
             contextlib.redirect_stdout(io.StringIO()) as terminal:
            self.assertEqual(brightness.main(['export', '--output', str(output)]), 0)
        request.assert_not_called()
        self.assertEqual(set(json.loads(output.read_text())), {'host', 'token'})
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(self.token, terminal.getvalue())

    def test_private_kit_contains_only_accessory_installer_and_portable_profile(self):
        brightness.write_private(self.profile, {'host': brightness.HOST, 'token': self.token})
        destination = self.root / 'kit/clock-brightness-PRIVATE.tar.gz'
        with patch.object(brightness, 'controller_status') as request, \
             contextlib.redirect_stdout(io.StringIO()) as terminal:
            self.assertEqual(brightness.main(['kit', '--output', str(destination)]), 0)
        request.assert_not_called()
        self.assertEqual(destination.stat().st_mode & 0o777, 0o600)
        with tarfile.open(destination) as archive:
            self.assertEqual({m.name for m in archive.getmembers() if m.isfile()}, {
                'clock-brightness-kit/brightness.py', 'clock-brightness-kit/install.sh',
                'clock-brightness-kit/private/brightness.json'})
            self.assertEqual(json.load(archive.extractfile('clock-brightness-kit/private/brightness.json')),
                             {'host': brightness.HOST, 'token': self.token})
            installer = archive.extractfile('clock-brightness-kit/install.sh').read().decode()
            self.assertNotIn('systemctl', installer)
            self.assertNotIn('nmcli', installer)
            self.assertIn('setup --profile', installer)
        self.assertNotIn(self.token, terminal.getvalue())

    def test_status_only_sends_authenticated_get(self):
        profile = brightness.profile_data({'token': self.token})
        connection = MagicMock()
        response = connection.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"firmware":"v5","mode":"DIRECT_OPEN_DRAIN","ip":"192.168.87.23"}'
        with patch.object(brightness.http.client, 'HTTPConnection', return_value=connection) as connect:
            self.assertTrue(brightness.controller_status(profile)['ok'])
        connect.assert_called_once_with(brightness.HOST, 80, timeout=3.5)
        self.assertEqual(connection.request.call_args.args, ('GET', '/status'))
        self.assertEqual(connection.request.call_args.kwargs['headers']['Authorization'], 'Bearer ' + self.token)
        connection.close.assert_called_once()

    def test_wrong_firmware_is_rejected(self):
        connection = MagicMock()
        connection.getresponse.return_value.status = 200
        connection.getresponse.return_value.read.return_value = b'{"firmware":"v2"}'
        with patch.object(brightness.http.client, 'HTTPConnection', return_value=connection), \
             self.assertRaisesRegex(RuntimeError, 'Unexpected'):
            brightness.controller_status({'token': self.token})

    def test_usb_setup_reuses_credentials_and_only_provisions_the_accessory(self):
        profile = brightness.profile_data({'token': self.token})
        serial = MagicMock()
        serial.query.side_effect = [brightness.IDENTITY, 'OFF: both outputs RELEASED; DISARMED',
            'PROVISION: saved; connecting; both outputs RELEASED; DISARMED',
            'WIFI: CONNECTED; IP=192.168.87.23; hostname=cn5-brightness.local', 'OFF']
        with patch.object(brightness, 'SerialController', return_value=serial), \
             patch.object(brightness, 'wifi_settings', return_value=('test network', 'test password')), \
             patch.object(brightness, 'controller_status', return_value={'ok': True}) as status:
            self.assertTrue(brightness.provision_usb('/dev/test-xiao', profile)['ok'])
        commands = [call.args[0] for call in serial.query.call_args_list]
        self.assertEqual(commands[0:2], ['HELP', 'OFF'])
        self.assertTrue(commands[2].startswith('PROVISION '))
        self.assertTrue(commands[2].endswith(self.token))
        self.assertEqual(commands[-1], 'OFF')
        self.assertFalse(any(command.startswith(('ARM', 'LEFT', 'RIGHT')) for command in commands))
        status.assert_called_once_with(profile, '192.168.87.23')
        self.assertEqual(json.loads(self.profile.read_text())['token'], self.token)

    def test_wrong_usb_device_receives_no_provision_or_output_commands(self):
        serial = MagicMock()
        serial.query.return_value = 'Some other USB device'
        with patch.object(brightness, 'SerialController', return_value=serial), \
             patch.object(brightness, 'wifi_settings', return_value=('network', 'password')), \
             self.assertRaisesRegex(RuntimeError, 'not the expected'):
            brightness.provision_usb('/dev/test-xiao', None)
        serial.query.assert_called_once_with('HELP')
        self.assertFalse(self.profile.exists())
        serial.close.assert_called_once()

    def test_failure_output_does_not_echo_credentials_from_exception(self):
        with patch.object(brightness, 'setup', side_effect=OSError(self.token)), \
             contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(brightness.main(['setup']), 1)
        self.assertNotIn(self.token, output.getvalue())

    def test_hotspot_enrollment_preserves_controller_identity_and_sends_no_button_commands(self):
        brightness.write_private(self.profile, {'host': brightness.HOST, 'token': self.token})
        mode=self.root/'wifi-mode.json'
        mode.write_text(json.dumps({'carSsid':'clock-99a370','carPassword':'private-hotspot-password'}))
        before={'firmware':'v5','network_schema':2}
        after={'firmware':'v5','preferred_configured':True,'preferred_ssid_hex':'clock-99a370'.encode().hex()}
        with patch.object(brightness.os,'geteuid',return_value=0),patch.object(brightness,'WIFI_MODE',mode), \
             patch.object(brightness,'controller_request',side_effect=[before,after]) as request, \
             contextlib.redirect_stdout(io.StringIO()) as terminal:
            self.assertEqual(brightness.main(['enroll-carplay']),0)
        self.assertEqual(request.call_args_list[0].args,({'host':brightness.HOST,'token':self.token},))
        self.assertEqual(request.call_args_list[1].args[1:],('POST','/wifi/preferred'))
        self.assertEqual(request.call_args_list[1].kwargs['form'],{'ssid':'clock-99a370','password':'private-hotspot-password'})
        self.assertEqual(json.loads(self.profile.read_text())['token'],self.token)
        self.assertNotIn(self.token,terminal.getvalue());self.assertNotIn('private-hotspot-password',terminal.getvalue())

    def test_legacy_firmware_receives_no_hotspot_credentials(self):
        brightness.write_private(self.profile,{'host':brightness.HOST,'token':self.token})
        mode=self.root/'wifi-mode.json';mode.write_text(json.dumps({'carSsid':'clock-99a370','carPassword':'private-hotspot-password'}))
        with patch.object(brightness.os,'geteuid',return_value=0),patch.object(brightness,'WIFI_MODE',mode), \
             patch.object(brightness,'controller_request',return_value={'firmware':'v5'}) as request, \
             self.assertRaisesRegex(RuntimeError,'Update'):
            brightness.enroll_carplay()
        self.assertEqual(request.call_count,1)
