import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import device_name as naming
import launch


class DeviceNameTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.serial = root / 'serial-number'
        self.cpuinfo = root / 'cpuinfo'
        for key, value in [('SERIAL_FILE', self.serial), ('CPUINFO_FILE', self.cpuinfo)]:
            mock = patch.object(naming, key, value)
            mock.start()
            self.addCleanup(mock.stop)

    def test_device_tree_serial_produces_stable_lowercase_name(self):
        self.serial.write_bytes(b'10000000AB99A370\0')
        self.assertEqual(naming.device_name(), 'clock-99a370')
        self.assertEqual(naming.device_name(), 'clock-99a370')
        self.serial.write_bytes(b'10000000AB123456\0')
        self.assertEqual(naming.device_name(), 'clock-123456')

    def test_older_pi_kernel_uses_cpuinfo_serial(self):
        self.serial.write_text('invalid serial')
        self.cpuinfo.write_text('Hardware\t: BCM2835\nSerial\t\t: 00000000AB99A370\n')
        self.assertEqual(naming.device_name(), 'clock-99a370')

    def test_non_pi_keeps_legacy_name_and_explicit_name_is_supported(self):
        self.assertEqual(naming.device_name(), 'PlayPort')
        self.assertEqual(naming.device_name({'deviceName': 'clock-custom'}), 'clock-custom')

    def test_installer_name_command_needs_no_private_configuration(self):
        self.serial.write_bytes(b'10000000AB99A370\0')
        with patch.object(launch, 'CONFIG', self.serial.with_name('missing-config')), \
             patch('sys.argv', ['launch.py', 'name']), contextlib.redirect_stdout(io.StringIO()) as output:
            launch.main()
        self.assertEqual(output.getvalue(), 'clock-99a370\n')
