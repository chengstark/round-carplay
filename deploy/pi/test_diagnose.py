import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('diagnose', Path(__file__).with_name('diagnose-connection.py'))
diagnose = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diagnose)


class ConnectionDiagnosisTests(unittest.TestCase):
    def exercise(self, current, journal='', host_state='active', hotspot=False, ip='192.168.1.2'):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'settings.json'
            config.write_text(json.dumps({'phone': 'AA:BB:CC:DD:EE:FF', 'ssid': 'test-network'}))
            network = Path(directory) / 'network.json'
            if hotspot:
                network.write_text(json.dumps({'ssid': 'clock-kiosk', 'address': '10.42.0.1'}))

            def command(args, **_kwargs):
                if args[:2] == ['bluetoothctl', 'show']:
                    return ('Powered: yes\n'
                            f'UUID: {diagnose.IAP_ACCESSORY}\n'
                            f'UUID: {diagnose.CARPLAY_DISCOVERY}\n')
                if args[:2] == ['bluetoothctl', 'info']:
                    return 'Paired: yes\nBonded: yes\nTrusted: yes'
                if args[0] == 'journalctl':
                    return journal
                if args[0] == 'systemctl':
                    return host_state if args[-1] == 'round-carplay-playport.service' else 'active'
                if args[0] == 'iw' and hotspot:
                    return 'Interface wlan0\n\tssid clock-kiosk\n\ttype AP\n'
                if args[0] == 'ip':
                    return f'3: wlan0 inet {ip}/24 scope global wlan0' if ip else ''
                if args[0] == 'iwgetid':
                    return '' if hotspot else 'test-network'
                return ''

            with patch.object(diagnose, 'CONFIG', config), \
                 patch.object(diagnose, 'NETWORK', network), \
                 patch.object(diagnose, 'command', side_effect=command), \
                 patch.object(diagnose.Path, 'is_file', return_value=True), \
                 patch.object(diagnose.urllib.request, 'urlopen') as http, \
                 contextlib.redirect_stdout(io.StringIO()) as output:
                if isinstance(current, Exception):
                    http.side_effect = current
                else:
                    http.return_value.__enter__.return_value.read.return_value = json.dumps(current).encode()
                result = diagnose.main()
                return result, output.getvalue()

    def test_hosted_hotspot_without_iwgetid_uses_live_wifi_profile(self):
        result, output = self.exercise({'sessionActive': True}, hotspot=True, ip='10.42.0.1')
        self.assertEqual(result, 0)
        self.assertIn('RESULT ready', output)
        self.assertNotIn('clock-kiosk', output)
        for ip in ('', '192.168.1.2'):
            result, output = self.exercise({'sessionActive': False}, hotspot=True, ip=ip)
            self.assertEqual(result, 1)
            self.assertIn('RESULT stopped at Wi-Fi', output)

    def test_old_success_does_not_hide_current_disconnect(self):
        result, output = self.exercise({'sessionActive': False},
            'bt-bridge: RFCOMM channel open\nwireless bootstrap accepted by the iPhone\n'
            'CarPlay session active\nCarPlay session ended\n')
        self.assertEqual(result, 1)
        self.assertIn('WAIT iAP transport: current connection stage unavailable', output)
        self.assertIn('WAIT Wi-Fi handoff', output)
        self.assertIn('WAIT CarPlay: no active session reported by host', output)

    def test_first_failed_switch_cannot_borrow_an_earlier_handoff(self):
        result, output = self.exercise({'sessionActive': False, 'wirelessStage': 'bluetooth'},
            'bt-bridge: RFCOMM channel open\nwireless bootstrap accepted by the iPhone\n'
            'CarPlay session ended\nwaiting for native Bluetooth RFCOMM transport\n')
        self.assertEqual(result, 1)
        self.assertIn('WAIT iAP transport: waiting for iPhone iAP connection', output)
        self.assertIn('WAIT Wi-Fi handoff', output)
        self.assertIn('RESULT stopped at iAP transport', output)

    def test_live_progress_advances_only_the_confirmed_steps(self):
        for stage, stopped_at in [('starting', 'iAP transport'), ('handshake', 'Wi-Fi handoff'),
                                  ('wifi', 'CarPlay')]:
            with self.subTest(stage=stage):
                result, output = self.exercise({'sessionActive': False, 'wirelessStage': stage})
                self.assertEqual(result, 1)
                self.assertIn('RESULT stopped at ' + stopped_at, output)
                self.assertEqual('PASS Wi-Fi handoff' in output, stage == 'wifi')

    def test_unconfirmed_stage_never_implies_success(self):
        for report in [TimeoutError(), None, {'wirelessStage': 'wifi'},
                       {'sessionActive': False, 'wirelessStage': 'active'}]:
            with self.subTest(report=report):
                result, output = self.exercise(report)
                self.assertEqual(result, 1)
                self.assertIn('WAIT iAP transport: current connection stage unavailable', output)
                self.assertIn('WAIT Wi-Fi handoff', output)

    def test_inactive_host_cannot_report_an_active_connection(self):
        result, output = self.exercise({'sessionActive': True}, host_state='inactive')
        self.assertEqual(result, 1)
        self.assertIn('WAIT iAP transport', output)
        self.assertIn('WAIT CarPlay', output)

    def test_live_session_does_not_require_recent_bootstrap_logs(self):
        result, output = self.exercise({'sessionActive': True}, '')
        self.assertEqual(result, 0)
        self.assertIn('PASS CarPlay: session active now', output)

    def test_missing_session_flag_does_not_report_ready(self):
        result, output = self.exercise({}, 'CarPlay session active\n')
        self.assertEqual(result, 1)
        self.assertNotIn('RESULT ready', output)
