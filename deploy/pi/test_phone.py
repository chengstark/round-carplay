import importlib.util
import contextlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import MagicMock, call, patch

spec = importlib.util.spec_from_file_location('phone', Path(__file__).with_name('phone.py'))
phone = importlib.util.module_from_spec(spec)
spec.loader.exec_module(phone)


class EndLoop(Exception):
    pass


class DiscoveryError(Exception):
    pass


class PairingVisibilityTests(unittest.TestCase):
    def setUp(self):
        self.dbus = MagicMock()
        self.dbus.DBusException = DiscoveryError
        self.dbus.UInt32.side_effect = int
        self.dbus.Boolean.side_effect = bool
        self.objects, self.properties = MagicMock(), MagicMock()
        self.objects.GetManagedObjects.return_value = {
            '/org/bluez/hci0': {'org.bluez.Adapter1': {'Powered': True}}
        }
        self.dbus.Interface.side_effect = [self.objects, self.properties]
        modules = patch.dict('sys.modules', {'dbus': self.dbus})
        modules.start()
        self.addCleanup(modules.stop)

    def test_pairing_is_visible_for_five_minutes_and_hidden_afterward(self):
        with phone.pairing_visibility():
            self.assertEqual(self.properties.Set.call_args_list, [
                call('org.bluez.Adapter1', 'DiscoverableTimeout', 300),
                call('org.bluez.Adapter1', 'Discoverable', True),
            ])
        self.properties.Set.assert_called_with('org.bluez.Adapter1', 'Discoverable', False)

    def test_failed_native_pairing_also_closes_discovery(self):
        with self.assertRaisesRegex(OSError, 'native bridge failed'):
            with phone.pairing_visibility():
                raise OSError('native bridge failed')
        self.properties.Set.assert_called_with('org.bluez.Adapter1', 'Discoverable', False)

    def test_visibility_failure_prevents_starting_pairing_and_attempts_cleanup(self):
        self.properties.Set.side_effect = [None, DiscoveryError('rejected'), None]
        with self.assertRaisesRegex(RuntimeError, 'Cannot enable'):
            with phone.pairing_visibility():
                self.fail('Pairing must not start when discovery fails')
        self.properties.Set.assert_called_with('org.bluez.Adapter1', 'Discoverable', False)

    def test_powered_off_adapter_reports_error(self):
        self.objects.GetManagedObjects.return_value = {
            '/org/bluez/hci0': {'org.bluez.Adapter1': {'Powered': False}}
        }
        with self.assertRaisesRegex(RuntimeError, 'No powered Bluetooth adapter'):
            with phone.pairing_visibility():
                self.fail('Pairing must not start with Bluetooth off')
        self.properties.Set.assert_not_called()


class PhoneTests(unittest.TestCase):
    def exercise(self, bonded, requested=False, connected=False, reported_pair=False, held=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / 'settings.json'
            config.write_text(json.dumps({'phone': 'AA:BB:CC:DD:EE:FF', 'deviceName': 'clock-123456'}))
            state = root / 'state/phone.json'
            request = root / 'request'
            hold = root / 'hold'
            if held:
                hold.touch()
            if requested:
                request.touch()
            process = MagicMock()
            process.__enter__.return_value = process
            process.stdout = iter(['confirm this code on the iPhone: 001234\n'] +
                                  (['paired with AA:BB:CC:DD:EE:FF\n'] if reported_pair else []))
            process.wait.return_value = 1
            paired = subprocess.CompletedProcess([], 0, 'AA:BB:CC:DD:EE:FF iPhone' if bonded else '', '')
            with patch.multiple(phone, ROOT=root, STATE=state, CONFIG=config, REQUEST=request, HOLD=hold), \
                 patch.object(phone.subprocess, 'run', return_value=paired), \
                 patch.object(phone.subprocess, 'Popen', return_value=process) as start, \
                 patch.object(phone, 'pairing_visibility', return_value=contextlib.nullcontext()) as visible, \
                 patch.object(phone, 'connection_stage', return_value='active' if connected else 'bluetooth'), \
                 patch.object(phone.time, 'sleep', side_effect=EndLoop), \
                 patch.object(phone, 'status') as status:
                with self.assertRaises(EndLoop):
                    phone.main()
                if not requested:
                    visible.assert_not_called()
                    start.assert_not_called()
                    self.assertEqual(hold.exists(), held, 'Startup must preserve a user-requested manual handoff')
                    self.assertEqual(status.call_args.args[0], ('enrolling' if held else 'paired') if bonded else 'idle')
                    if bonded:
                        self.assertEqual(status.call_args.args[1], 'CarPlay connected.' if connected else
                                         'Bluetooth saved on the Pi. Tap Finish pairing, then select clock-123456 on your iPhone.' if held else
                                         'Connecting to your saved iPhone over Bluetooth…')
                        self.assertEqual(status.call_args.kwargs['connected'], connected)
                elif bonded and not held:
                    visible.assert_not_called()
                    start.assert_not_called()
                    self.assertFalse(request.exists())
                    self.assertFalse(hold.exists())
                    self.assertTrue((root / 'phone-retry-request').exists())
                    self.assertTrue(any(call.args[0] == 'connecting' for call in status.call_args_list))
                else:
                    visible.assert_called_once()
                    self.assertTrue(any('select clock-123456 in Bluetooth settings' in call.args[1]
                                        for call in status.call_args_list))
                    self.assertEqual(start.call_count, 1, 'A failure must wait for another press')
                    self.assertEqual(start.call_args.args[0][-2:], ['--pair-window', 'AA:BB:CC:DD:EE:FF'])
                    self.assertEqual(start.call_args.kwargs['env']['PLAYPORT_OUTBOUND_HOLD_FILE'], str(hold))
                    self.assertTrue(any(call.kwargs.get('code') == '001234' for call in status.call_args_list))
                    if reported_pair:
                        enrollment = next(call for call in status.call_args_list
                                          if call.args[1].startswith('Bluetooth paired.'))
                        self.assertEqual(enrollment.args[0], 'pairing', 'Keep the button disabled during enrollment')
                        self.assertNotIn('code', enrollment.kwargs, 'Clear the already-approved code')
                    self.assertFalse(request.exists())
                    self.assertTrue(hold.exists(),
                                    'A new bond must wait for the phone to initiate the first iAP connection')

    def test_saved_bond_is_reused_without_pairing(self):
        self.exercise(True)

    def test_missing_bond_waits_for_button(self):
        self.exercise(False)

    def test_live_carplay_is_reported_without_repairing(self):
        self.exercise(True, connected=True)

    def test_button_initiates_one_pair_attempt_and_exposes_code(self):
        self.exercise(False, requested=True)

    def test_connect_button_keeps_the_existing_bond(self):
        self.exercise(True, requested=True)

    def test_finish_pairing_reopens_target_window_without_deleting_bond(self):
        self.exercise(True, requested=True, held=True)

    def test_bond_success_keeps_enrollment_busy_and_clears_approved_code(self):
        self.exercise(False, requested=True, reported_pair=True)

    def test_manual_handoff_keeps_saved_bond_and_waits_for_user(self):
        self.exercise(True, held=True)

    def test_saved_connect_stops_waiting_on_live_carplay(self):
        with tempfile.TemporaryDirectory() as directory:
            hold = Path(directory) / 'hold'
            with patch.multiple(phone, HOLD=hold, REQUEST=hold.with_name('request')), patch.object(phone, 'status') as status, \
                 patch.object(phone, 'connection_stage', side_effect=['bluetooth', 'active']), \
                 patch.object(phone.time, 'sleep') as sleep:
                self.assertTrue(phone.connect_saved())
                self.assertFalse(hold.with_name('phone-retry-request').exists())
                self.assertEqual(status.call_args, call('paired', 'CarPlay connected.', connected=True))
                sleep.assert_called_once_with(1)

    def test_saved_connect_has_a_bounded_wait(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.multiple(phone, HOLD=Path(directory)/'hold', REQUEST=Path(directory)/'request'), patch.object(phone, 'status'), \
                 patch.object(phone.time, 'monotonic', side_effect=[0, 31]), \
                 patch.object(phone.time, 'sleep') as sleep:
                self.assertFalse(phone.connect_saved())
                sleep.assert_not_called()

    def test_one_tap_wakes_the_bridge_once_and_reports_handoff(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            marker = path / 'phone-retry-request'
            request = path / 'request'
            request.touch()
            consumed = []
            def consume(_):
                self.assertFalse(request.exists())
                consumed.append(marker.exists())
                marker.unlink(missing_ok=True)
            with patch.multiple(phone, HOLD=path/'hold', REQUEST=request), \
                 patch.object(phone, 'connection_stage', side_effect=['bluetooth','bluetooth','handshake','wifi','active']), \
                 patch.object(phone.time, 'sleep', side_effect=consume), patch.object(phone, 'status') as status:
                self.assertTrue(phone.connect_saved())
                self.assertEqual(consumed, [True, False, False, False])
                self.assertIn('Wi-Fi', status.call_args_list[-2].args[1])
                self.assertTrue(status.call_args.kwargs['connected'])

    def test_no_retry_while_host_status_unknown_or_already_active(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            with patch.multiple(phone, HOLD=path/'hold', REQUEST=path/'request'), \
                 patch.object(phone, 'connection_stage', side_effect=['starting', 'active']), \
                 patch.object(phone.time, 'sleep', side_effect=lambda _: self.assertFalse((path/'phone-retry-request').exists())), \
                 patch.object(phone, 'status'):
                self.assertTrue(phone.connect_saved())

    def test_old_numeric_code_clears_without_claiming_carplay(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / 'phone.json'
            with patch.object(phone, 'STATE', state):
                phone.status('pairing', 'Confirm this code on your iPhone', code='437735')
                phone.clear_stale_code('437735')
                current = json.loads(state.read_text())
                self.assertEqual(current['state'], 'pairing')
                self.assertNotIn('code', current)
                self.assertIn('Waiting', current['message'])
