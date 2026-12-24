#!/usr/bin/env python3
"""Run upstream PR #4 pairing only after a dashboard button request."""
import fcntl
import contextlib
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
import ssl
import urllib.request
from device_name import device_name

ROOT = Path.home() / '.local/share/round-carplay-pi'
STATE = ROOT / 'state/phone.json'
REQUEST = ROOT / 'state/phone-pair-request'
HOLD = ROOT / 'state/phone-connect-hold'
CONFIG = Path.home() / '.config/round-carplay-deploy/settings.json'
PAIRING_SECONDS = 300


@contextlib.contextmanager
def pairing_visibility():
    """Expose the powered adapter only during button-started enrollment.

    Pairable lets a known phone authenticate; Discoverable lets it find the Pi.
    The controller timeout also closes discovery if this worker is interrupted.
    """
    try:
        import dbus
    except ImportError as error:
        raise RuntimeError('Bluetooth discovery needs the python3-dbus runtime.') from error
    try:
        bus = dbus.SystemBus()
        objects = dbus.Interface(bus.get_object('org.bluez', '/'),
                                 'org.freedesktop.DBus.ObjectManager').GetManagedObjects()
        adapter = next((path for path, interfaces in objects.items()
                        if interfaces.get('org.bluez.Adapter1', {}).get('Powered')), None)
        if adapter is None:
            raise RuntimeError('No powered Bluetooth adapter is available for pairing.')
        properties = dbus.Interface(bus.get_object('org.bluez', adapter),
                                    'org.freedesktop.DBus.Properties')
    except dbus.DBusException as error:
        raise RuntimeError('Cannot access Bluetooth discovery.') from error
    try:
        try:
            properties.Set('org.bluez.Adapter1', 'DiscoverableTimeout', dbus.UInt32(PAIRING_SECONDS))
            properties.Set('org.bluez.Adapter1', 'Discoverable', dbus.Boolean(True))
        except dbus.DBusException as error:
            raise RuntimeError('Cannot enable the Bluetooth pairing window.') from error
        yield
    finally:
        try:
            properties.Set('org.bluez.Adapter1', 'Discoverable', dbus.Boolean(False))
        except dbus.DBusException as error:
            print('Bluetooth discovery cleanup failed; controller timeout remains active: ' + str(error), flush=True)


def status(state, message, **extra):
    temporary = STATE.with_suffix('.tmp')
    temporary.write_text(json.dumps(dict(state=state, message=message, **extra)))
    temporary.chmod(0o600)
    temporary.replace(STATE)


def connection_stage():
    try:
        with urllib.request.urlopen('https://127.0.0.1:8080/api/status', timeout=1,
                                    context=ssl._create_unverified_context()) as response:
            report = json.load(response)
            if report.get('sessionActive') is True:
                return 'active'
            if report.get('sessionActive') is False:
                stage = report.get('wirelessStage')
                return stage if stage in ('handshake', 'wifi', 'bluetooth') else 'starting'
    except (OSError, ValueError, AttributeError):
        pass
    return 'starting'


def progress_message(stage, waiting=False):
    if stage == 'handshake':
        return 'Bluetooth connected. Starting CarPlay…'
    if stage == 'wifi':
        return 'Bluetooth connected. Waiting for the iPhone to join CarPlay Wi-Fi…'
    if stage == 'starting':
        return 'Checking the CarPlay receiver…'
    if waiting:
        return 'Still waiting for Bluetooth. Retrying automatically. Check that your iPhone is nearby with Bluetooth and Wi-Fi on.'
    return 'Connecting to your saved iPhone over Bluetooth…'


def clear_stale_code(code):
    try:
        current = json.loads(STATE.read_text())
        if current.get('state') == 'pairing' and current.get('code') == code:
            status('pairing', 'Waiting for the iPhone to finish pairing and open CarPlay.')
    except (OSError, ValueError):
        pass


def connect_saved():
    status('connecting', 'Connecting to CarPlay using the saved Bluetooth pairing…')
    REQUEST.unlink(missing_ok=True)
    retry = HOLD.with_name('phone-retry-request')
    requested = False
    last = None
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        stage = connection_stage()
        if stage == 'active':
            retry.unlink(missing_ok=True)
            status('paired', 'CarPlay connected.', connected=True)
            return True
        if HOLD.exists():
            return False
        # Only the existing native connection loop or the wireless supervisor
        # may act on this. Never launch a competing pairing agent here.
        if not requested and stage != 'starting':
            retry.touch(mode=0o600)
            requested = True
            print('Saved phone retry requested at stage=' + stage, flush=True)
        if stage != last:
            status('connecting', progress_message(stage))
            last = stage
        time.sleep(1)
    retry.unlink(missing_ok=True)
    return False


def main():
    STATE.parent.mkdir(parents=True, exist_ok=True)
    with (STATE.parent / 'phone.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        run()


def run():
    last_failure = False
    still_waiting = False
    while True:
        try:
            settings = json.loads(CONFIG.read_text())
            name = device_name(settings)
            address = settings['phone'].upper()
            if not re.fullmatch(r'(?:[0-9A-F]{2}:){5}[0-9A-F]{2}', address):
                raise ValueError('Invalid configured phone address')
            bridge = ROOT / 'current/playport/linux/bt-bridge/bt-bridge'
            paired = subprocess.run([str(bridge), '--list'], capture_output=True, text=True, timeout=15)
            if paired.returncode:
                raise RuntimeError(paired.stderr.strip())
            bonded = address in paired.stdout
            if not REQUEST.exists():
                if bonded:
                    stage = connection_stage()
                    active = stage == 'active'
                    if active:
                        still_waiting = False
                        message = 'CarPlay connected.'
                    elif HOLD.exists():
                        message = ('Pairing window ended before CarPlay connected. Tap Finish pairing to retry.'
                                   if last_failure else
                                   f'Bluetooth saved on the Pi. Tap Finish pairing, then select {name} on your iPhone.')
                    else:
                        message = progress_message(stage, still_waiting)
                    status('enrolling' if HOLD.exists() and not active else 'paired', message, connected=active)
                elif last_failure:
                    status('error', 'Pairing did not complete. Open iPhone Bluetooth settings and tap Pair iPhone to try again.')
                else:
                    status('idle', 'Open iPhone Settings → Bluetooth, then tap Pair iPhone.')
                time.sleep(2)
                continue
            if bonded and not HOLD.exists():
                still_waiting = not connect_saved()
                continue
            # Initial enrollment must be initiated by the iPhone. The Pi opens
            # a target-only pairing window while its accessory listener waits.
            HOLD.touch(mode=0o600, exist_ok=True)
            last_failure = False
            status('pairing', f'On your iPhone, select {name} in Bluetooth settings and approve the code.')
            REQUEST.unlink(missing_ok=True)
            with pairing_visibility(), subprocess.Popen([str(bridge), '--pair-window', address], stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, text=True, bufsize=1,
                                  env={**os.environ, 'PLAYPORT_OUTBOUND_HOLD_FILE': str(HOLD)}) as process:
                last = ''
                code_timer = None
                try:
                    for line in process.stdout:
                        last = line.strip()
                        print(last, flush=True)
                        code = re.search(r'confirm this code on the iPhone: (\d{6})', last)
                        if code:
                            if code_timer:
                                code_timer.cancel()
                            status('pairing', 'Confirm this code on your iPhone', code=code[1])
                            code_timer = threading.Timer(30, clear_stale_code, args=(code[1],))
                            code_timer.daemon = True
                            code_timer.start()
                        elif last.startswith('paired with '):
                            if code_timer:
                                code_timer.cancel()
                            status('pairing', 'Bluetooth paired. Waiting for the iPhone to open CarPlay.')
                    result = process.wait()
                finally:
                    if code_timer:
                        code_timer.cancel()
            last_failure = result != 0
        except (OSError, ValueError, KeyError, RuntimeError, subprocess.TimeoutExpired) as error:
            print(str(error), flush=True)
            status('error', 'Phone connection unavailable. Check Bluetooth on the Pi.')
            time.sleep(10)


if __name__ == '__main__':
    main()
