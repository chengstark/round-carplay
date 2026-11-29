"""Stable accessory name shared by the launcher, installer and pairing menu."""
from pathlib import Path
import re

SERIAL_FILE = Path('/proc/device-tree/serial-number')
CPUINFO_FILE = Path('/proc/cpuinfo')


def device_name(settings=None):
    if settings and settings.get('deviceName'):
        return settings['deviceName']
    try:
        serial = SERIAL_FILE.read_text().strip('\0\r\n ').lower()
    except OSError:
        serial = ''
    if not re.fullmatch(r'[0-9a-f]{6,}', serial):
        try:
            match = re.search(r'^Serial\s*:\s*([0-9a-fA-F]{6,})\s*$',
                              CPUINFO_FILE.read_text(), re.MULTILINE)
            serial = match[1].lower() if match else ''
        except OSError:
            serial = ''
    return 'clock-' + serial[-6:] if serial else 'PlayPort'
