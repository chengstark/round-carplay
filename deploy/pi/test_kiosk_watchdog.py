"""Exercise recovery without contacting a backend or starting a browser."""
import subprocess
import unittest
from unittest.mock import patch

import kiosk_watchdog as watchdog


class KioskWatchdogTests(unittest.TestCase):
    command = ['/usr/bin/chromium', '--kiosk']

    def setUp(self):
        self.spawn = self.mock(watchdog.subprocess, 'Popen')
        self.browser = self.spawn.return_value
        self.execute = self.mock(watchdog.os, 'execv')
        self.urlopen = self.mock(watchdog.urllib.request, 'urlopen')
        self.clock = self.mock(watchdog.time, 'monotonic')

    def mock(self, obj, attr):
        context = patch.object(obj, attr)
        self.addCleanup(context.stop)
        return context.start()

    def simulate(self, times, pulses, shutdown):
        self.clock.side_effect = [0, *times]
        self.browser.wait.side_effect = [subprocess.TimeoutExpired('browser', 4)] * len(times) + shutdown
        with patch.object(watchdog, 'page_age_ms', side_effect=[None, *pulses]):
            return watchdog.run(self.command)

    def test_unavailable_or_unsupported_backend_preserves_native_recovery(self):
        for body in [b'<html>', b'{}', b'{"ageMs":false}', b'{"ageMs":-1}', b'{"ageMs":NaN}']:
            self.urlopen.return_value.__enter__.return_value.read.return_value = body
            watchdog.run(self.command)
            self.execute.assert_called_with(self.command[0], self.command)
            self.execute.reset_mock()
        self.urlopen.side_effect = TimeoutError()
        watchdog.run(self.command)
        self.execute.assert_called_once_with(self.command[0], self.command)
        self.spawn.assert_not_called()

    def test_slow_start_then_healthy_until_normal_browser_exit(self):
        result = self.simulate([24, 44, 48, 120], [None, None, 3200, 15], [0])
        self.assertEqual(result, 0)
        self.spawn.assert_called_once_with(self.command + ['--disable-hang-monitor', '--noerrdialogs'])
        self.browser.terminate.assert_not_called()

    def test_no_first_pulse_restarts_after_startup_grace(self):
        self.assertEqual(self.simulate([44, 48], [None, None], [-15]), -15)
        self.assertEqual(self.browser.wait.call_count, 3)
        self.browser.terminate.assert_called_once_with()
        self.browser.kill.assert_not_called()

    def test_backend_outage_and_restart_do_not_recycle_browser(self):
        self.simulate([45, 65, 100, 104, 108, 130, 134, 140],
                      [12, OSError(), ValueError(), 60000, 1000, None, None, 0], [0])
        self.browser.terminate.assert_not_called()

    def test_stale_renderer_escalates_only_for_its_own_stuck_child(self):
        result = self.simulate([48, 64, 68], [0, 16000, 20000],
                               [subprocess.TimeoutExpired('browser', 3), -9])
        self.assertEqual(result, -9)
        self.browser.terminate.assert_called_once_with()
        self.browser.kill.assert_called_once_with()
        self.assertEqual([call.kwargs.get('timeout') for call in self.browser.wait.call_args_list],
                         [4, 4, 4, 3, None])
