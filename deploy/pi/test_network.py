import importlib.util
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch, MagicMock

spec = importlib.util.spec_from_file_location('network', Path(__file__).with_name('network.py'))
network = importlib.util.module_from_spec(spec)
spec.loader.exec_module(network)


class NetworkRestartTests(unittest.TestCase):
    def test_saved_phone_can_initiate_without_reopening_pairing_or_discovery(self):
        manager, props, bus = MagicMock(), MagicMock(), MagicMock()
        manager.GetManagedObjects.return_value={'/org/bluez/hci0':{'org.bluez.Adapter1':{
            'Powered':True,'Connectable':False,'Discoverable':False,'Pairable':False}}}
        bus.get_object.side_effect=lambda _name,path:path
        module=SimpleNamespace(SystemBus=lambda:bus,Interface=lambda path,_iface:manager if path=='/' else props)
        with patch.dict('sys.modules',{'dbus':module}),patch.object(network,'diagnostic'):
            self.assertTrue(network.ensure_bluetooth_connectable())
        props.Set.assert_called_once_with('org.bluez.Adapter1','Connectable',True,timeout=3)

    def test_existing_connectability_is_not_rewritten(self):
        manager, props, bus = MagicMock(), MagicMock(), MagicMock()
        manager.GetManagedObjects.return_value={'/org/bluez/hci0':{'org.bluez.Adapter1':{'Powered':True,'Connectable':True}}}
        bus.get_object.side_effect=lambda _name,path:path
        module=SimpleNamespace(SystemBus=lambda:bus,Interface=lambda path,_iface:manager if path=='/' else props)
        with patch.dict('sys.modules',{'dbus':module}):self.assertTrue(network.ensure_bluetooth_connectable())
        props.Set.assert_not_called()
    def test_unavailable_or_incomplete_status_defers_restart(self):
        with patch.object(network.urllib.request, 'urlopen', side_effect=OSError('starting')):
            self.assertTrue(network.carplay_active())
        with patch.object(network.urllib.request, 'urlopen') as request:
            request.return_value.__enter__.return_value.read.return_value = b'{}'
            self.assertTrue(network.carplay_active())
            request.return_value.__enter__.return_value.read.return_value = b'{"sessionActive": false}'
            self.assertFalse(network.carplay_active())

    def test_recovery_defers_restart_until_carplay_session_ends(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            network_file = root / 'network.json'
            pending = root / 'pending'
            user_file = root / 'pi-user'
            user_file.write_text('pi')
            network_file.write_text(json.dumps({
                'ssid': 'test-network', 'password': 'test-password', 'address': '192.0.2.20',
            }))

            def nm(*args, **_kwargs):
                values = {
                    '802-11-wireless.ssid': 'test-network',
                    '802-11-wireless.mode': 'infrastructure',
                    '802-11-wireless-security.psk': 'test-password',
                    '802-11-wireless.powersave,connection.autoconnect,connection.autoconnect-retries': '2\nyes\n0',
                }
                return next(values[arg] for arg in args if arg in values)

            commands = []
            def run(*args, **_kwargs):
                commands.append(args)
                if args == ('iw', 'dev', 'wlan0', 'get', 'power_save'):
                    return 'Power save: off'
                return ''

            with patch.multiple(network, NETWORK_FILE=network_file, PENDING_RESTART=pending,
                                INTERNET_MODE=root / 'internet-mode', USER_FILE=user_file), \
                 patch.object(network, 'active_uuid', return_value='test-uuid'), \
                 patch.object(network, 'nm', side_effect=nm), \
                 patch.object(network, 'addresses', return_value=[{'interface': 'wlan0', 'address': '192.0.2.63'}]), \
                 patch.object(network, 'run', side_effect=run), \
                 patch.object(network, 'carplay_active', side_effect=[True, False]), \
                 patch.object(network.pwd, 'getpwnam', return_value=SimpleNamespace(pw_gid=1000)), \
                 patch.object(network.os, 'chown'):
                self.assertTrue(network.sync_network())
                self.assertTrue(pending.exists())
                self.assertFalse(any(c[0] == 'systemctl' for c in commands))
                self.assertNotIn(('iw', 'dev', 'wlan0', 'set', 'power_save', 'off'), commands,
                                 'an already configured radio must not be rewritten on every recovery tick')
                self.assertFalse(network.sync_network())
                self.assertFalse(pending.exists())
                self.assertEqual([c for c in commands if c[0] == 'systemctl'], [
                    ('systemctl', '--no-block', 'try-restart', 'round-carplay-playport.service'),
                ])


class WifiModeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.mode = root / 'mode.json'
        self.metadata = root / 'network.json'
        self.profile = root / 'car.nmconnection'
        self.user = root / 'pi-user'
        self.user.write_text('pi')
        settings = root / '.config/round-carplay-deploy/settings.json'
        settings.parent.mkdir(parents=True)
        settings.write_text(json.dumps({'phone': '00:11:22:33:44:55'}))
        self.current = 'home-uuid'
        self.commands = []
        self.fail_car = False
        for name, value in [('MODE_FILE', self.mode), ('NETWORK_FILE', self.metadata),
                            ('CAR_PROFILE', self.profile), ('USER_FILE', self.user),
                            ('MODE_LOCK', root / 'mode.lock'),
                            ('INTERNET_MODE', root / 'internet-mode'),
                            ('PENDING_RESTART', root / 'pending')]:
            patcher = patch.object(network, name, value)
            patcher.start(); self.addCleanup(patcher.stop)
        for target, kwargs in [
            ('ensure_bluetooth_connectable', {'return_value': True}),
            ('active_uuid', {'side_effect': lambda: self.current}),
            ('car_ssid', {'return_value': 'clock-aabbcc'}),
            ('nm', {'side_effect': self.nm}),
            ('run', {'side_effect': self.run_command}),
            ('addresses', {'side_effect': lambda: [{'interface': 'wlan0', 'address':
                network.CAR_ADDRESS if self.current != 'home-uuid' else '192.0.2.20'}]}),
            ('carplay_active', {'return_value': True}),
        ]:
            patcher = patch.object(network, target, **kwargs)
            patcher.start(); self.addCleanup(patcher.stop)
        patcher = patch.object(network.pwd, 'getpwnam', return_value=SimpleNamespace(pw_gid=1000, pw_dir=str(root)))
        patcher.start(); self.addCleanup(patcher.stop)
        patcher = patch.object(network.os, 'chown')
        patcher.start(); self.addCleanup(patcher.stop)

    def run_command(self, *args, **kwargs):
        self.commands.append(args)
        return 'Power save: off' if args[:2] == ('iw', 'dev') else ''

    def nm(self, *args, **kwargs):
        self.commands.append(('nmcli', *args))
        if 'up' in args:
            target = args[args.index('uuid') + 1]
            if self.fail_car and target != 'home-uuid':
                raise RuntimeError('test AP activation failure')
            self.current = target
        current = args[-1] if 'uuid' in args else self.current
        values = {
            '802-11-wireless.mode': 'infrastructure' if current == 'home-uuid' else 'ap',
            '802-11-wireless.ssid': 'home-network' if current == 'home-uuid' else 'clock-aabbcc',
            '802-11-wireless-security.psk': 'home-test-password' if current == 'home-uuid' else json.loads(self.mode.read_text())['carPassword'],
            '802-11-wireless.powersave,connection.autoconnect,connection.autoconnect-retries': '2\nyes\n0',
        } if self.mode.exists() else {
            '802-11-wireless.mode': 'infrastructure', '802-11-wireless.ssid': 'home-network',
        }
        return next((values[arg] for arg in args if arg in values), '')

    def test_car_mode_uses_stable_private_ap_and_announces_its_actual_credentials(self):
        result = network.set_mode('carplay')
        self.assertTrue(result['ok'])
        self.assertEqual(result['mode'], 'carplay')
        config = json.loads(self.mode.read_text())
        self.assertEqual(config['internetUuid'], 'home-uuid')
        self.assertEqual(config['internetSsid'], 'home-network')
        metadata = json.loads(self.metadata.read_text())
        self.assertEqual(metadata['address'], '10.42.0.1')
        self.assertEqual(metadata['ssid'], config['carSsid'])
        self.assertEqual(metadata['password'], config['carPassword'])
        self.assertEqual(self.mode.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.profile.stat().st_mode & 0o777, 0o600)
        self.assertIn('mode=ap', self.profile.read_text())
        self.assertIn('method=shared', self.profile.read_text())
        self.assertNotIn(config['carPassword'], str(self.commands))
        self.assertNotIn(config['carPassword'], json.dumps(result))
        self.assertIn(('bluetoothctl', '--timeout', '5', 'disconnect', '00:11:22:33:44:55'), self.commands)
        self.assertFalse(any('remove' in command for command in self.commands), 'network switching must retain the phone bond')
        before = list(self.commands)
        self.assertTrue(network.set_mode('carplay')['ok'])
        self.assertFalse(any(c[0] == 'systemctl' and ('stop' in c or 'restart' in c) for c in self.commands[len(before):]), 'same mode must not interrupt CarPlay')

    def test_return_to_internet_restores_selected_network_and_preserves_ap_identity(self):
        network.set_mode('carplay')
        original = json.loads(self.mode.read_text())
        result = network.set_mode('internet')
        self.assertTrue(result['ok'])
        self.assertEqual(self.current, 'home-uuid')
        updated = json.loads(self.mode.read_text())
        self.assertEqual(updated['mode'], 'internet')
        self.assertEqual(updated['carPassword'], original['carPassword'])
        self.assertEqual(updated['carUuid'], original['carUuid'])
        self.assertEqual(json.loads(self.metadata.read_text())['password'], 'home-test-password')
        self.assertTrue(any('connection.autoconnect' in c and 'no' in c for c in self.commands))
        self.assertTrue(network.INTERNET_MODE.exists())
        self.assertEqual([c for c in self.commands if c[0]=='systemctl'][-1],
                         ('systemctl','--no-block','stop','round-carplay-playport.service'))

    def test_failed_switch_restores_previous_mode_and_network(self):
        self.fail_car = True
        result = network.set_mode('carplay')
        self.assertFalse(result['ok'])
        self.assertEqual(self.current, 'home-uuid')
        self.assertEqual(json.loads(self.mode.read_text())['mode'], 'internet')
        self.assertIn('Restored', result['message'])

    def test_recovery_reactivates_selected_ap_without_trying_home_router(self):
        network.set_mode('carplay')
        target = self.current
        self.commands.clear()
        network.recover_network()
        self.assertFalse(any('up' in c for c in self.commands), 'a healthy AP must not be restarted')
        self.current = None
        self.commands.clear()
        network.recover_network()
        self.assertEqual(self.current, target)
        activations = [c for c in self.commands if 'up' in c]
        self.assertEqual(len(activations), 1)
        self.assertIn(target, activations[0])
        self.assertNotIn('home-uuid', activations[0])

    def test_hotspot_recovery_does_not_restart_during_phone_handoff(self):
        network.set_mode('carplay')
        self.commands.clear()
        # Late sync left stale metadata while the host still appears idle.
        self.metadata.write_text('{}')
        network.PENDING_RESTART.touch()
        with patch.object(network, 'carplay_active', return_value=False):
            network.recover_network()
            network.recover_network()
        self.assertEqual(json.loads(self.metadata.read_text())['address'], network.CAR_ADDRESS)
        self.assertFalse(network.PENDING_RESTART.exists())
        self.assertFalse(any(c[0] == 'systemctl' for c in self.commands))

    def test_nmcli_text_powersave_does_not_rewrite_healthy_hotspot(self):
        network.set_mode('carplay')
        self.commands.clear()
        def textual(*args, **kwargs):
            if any('powersave,' in arg for arg in args):
                return 'disable\nyes\n0'
            return self.nm(*args, **kwargs)
        with patch.object(network, 'nm', side_effect=textual) as nm:
            network.recover_network()
            self.assertFalse(any('modify' in c.args for c in nm.call_args_list))

    def test_invalid_mode_is_rejected_before_any_network_commands(self):
        with self.assertRaises(ValueError): network.set_mode('something-else')
        self.assertEqual(self.commands, [])

    def test_status_distinguishes_an_activated_network_from_an_unfinished_switch(self):
        network.set_mode('carplay')
        self.assertFalse(network.mode_status()['switching'])
        with network.MODE_LOCK.open('w') as lock:
            network.fcntl.flock(lock, network.fcntl.LOCK_EX)
            status = network.mode_status()
            self.assertTrue(status['connected'])
            self.assertTrue(status['switching'])
        self.assertFalse(network.mode_status()['switching'])

    def test_boot_restores_selected_role_before_clearing_the_old_phone_link(self):
        network.set_mode('carplay')
        self.current = 'home-uuid'
        self.commands.clear()
        network.prepare_boot()
        activate = next(i for i,c in enumerate(self.commands) if 'up' in c)
        disconnect = next(i for i,c in enumerate(self.commands) if c[0] == 'bluetoothctl')
        self.assertLess(activate, disconnect)
        self.assertEqual(self.current, json.loads(self.mode.read_text())['carUuid'])

    def test_internet_boot_and_recovery_keep_carplay_stopped(self):
        network.set_mode('carplay')
        network.set_mode('internet')
        self.commands.clear()
        network.prepare_boot()
        network.recover_network()
        self.assertTrue(network.INTERNET_MODE.exists())
        self.assertFalse(any(c[0]=='systemctl' and ('start' in c or 'try-restart' in c) for c in self.commands))
        network.set_mode('carplay')
        self.assertFalse(network.INTERNET_MODE.exists())


if __name__ == '__main__':
    unittest.main()
