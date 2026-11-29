#!/usr/bin/env python3
"""Set up only the CN5 brightness accessory; never change Pi networking or CarPlay."""
import argparse
import http.client
import ipaddress
import io
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import subprocess
import sys
import tarfile
import termios
import time
import tty
from urllib.parse import urlencode

def pi_home():
    installed = Path('/etc/round-carplay/pi-user')
    if os.geteuid() == 0 and installed.is_file():
        return Path(pwd.getpwnam(installed.read_text().strip()).pw_dir)
    return Path.home()


ROOT = pi_home() / '.local/share/round-carplay-pi'
PROFILE = ROOT / 'private/brightness.json'
SETTINGS = pi_home() / '.config/round-carplay-deploy/settings.json'
NETWORK = Path('/etc/round-carplay/network.json')
WIFI_MODE = Path('/etc/round-carplay/wifi-mode.json')
HOST = 'cn5-brightness.local'
IDENTITY = 'CN5 brightness bench test v5 DIRECT_OPEN_DRAIN (Wi-Fi + USB + OTA)'


def profile_data(value):
    token = value.get('token') if isinstance(value, dict) else None
    if not isinstance(token, str) or not re.fullmatch(r'[0-9a-f]{64}', token):
        raise ValueError('A saved brightness profile with a valid controller token is required.')
    # The accessory advertises this stable name. Never carry an old DHCP IP to
    # a replacement Pi; the network resolves its current address automatically.
    return {'host': HOST, 'token': token}


def write_private(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + '.' + secrets.token_hex(6) + '.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'w') as output:
            json.dump(value, output, indent=2)
            output.write('\n')
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def saved_profile(source=None):
    candidates = [Path(source)] if source else [
        PROFILE,
        ROOT / 'state/dashboard/cn5-brightness.json',
        Path.home() / '.config/pi-carplay/cn5-brightness.json',
        Path.home() / '.config/round-carplay/cn5-brightness.json',
    ]
    for path in candidates:
        if path.is_file():
            return profile_data(json.loads(path.read_text()))
    return None


def controller_request(profile, method='GET', path='/status', host=HOST, form=None):
    if host != HOST:
        address = ipaddress.ip_address(host)
        if address.version != 4 or not address.is_private or address.is_loopback:
            raise ValueError('Expected a private controller IPv4 address.')
    connection = http.client.HTTPConnection(host, 80, timeout=3.5)
    try:
        headers = {'Authorization': 'Bearer ' + profile['token'], 'Accept': 'application/json'}
        if form is not None: headers['Content-Type'] = 'application/x-www-form-urlencoded'
        if form is None: connection.request(method, path, headers=headers)
        else: connection.request(method, path, body=urlencode(form), headers=headers)
        reply = connection.getresponse()
        if reply.status != 200:
            raise RuntimeError('Brightness controller rejected its saved credentials.')
        body = reply.read(16385)
        if len(body) > 16384:
            raise RuntimeError('Invalid brightness controller response.')
        state = json.loads(body)
        if not isinstance(state, dict) or state.get('firmware') != 'v5' or state.get('mode') != 'DIRECT_OPEN_DRAIN':
            raise RuntimeError('Unexpected brightness controller firmware.')
        return state
    finally:
        connection.close()


def controller_status(profile, host=HOST):
    state = controller_request(profile, host=host)
    return {'ok': True, 'configured': True, 'host': HOST, 'ip': state.get('ip'),
            'build': state.get('build'), 'networkRole': state.get('network_role'),
            'networkSchema': state.get('network_schema'), 'message': 'Brightness controller ready'}


def enroll_carplay():
    if os.geteuid() != 0:
        raise RuntimeError('Use sudo to enroll the Pi private hotspot.')
    profile = saved_profile()
    if not profile: raise RuntimeError('Import the saved brightness profile first.')
    mode = json.loads(WIFI_MODE.read_text())
    ssid, password = mode.get('carSsid'), mode.get('carPassword')
    if not isinstance(ssid, str) or not re.fullmatch(r'clock-[0-9a-f]{6}', ssid) or not isinstance(password, str) or not 8 <= len(password.encode()) <= 63:
        raise RuntimeError('The Pi hotspot has not been configured.')
    before = controller_request(profile)
    if before.get('network_schema') != 2:
        raise RuntimeError('Update the brightness controller to v5.1 dual Wi-Fi first.')
    after = controller_request(profile, 'POST', '/wifi/preferred', form={'ssid': ssid, 'password': password})
    if not after.get('preferred_configured') or after.get('preferred_ssid_hex') != ssid.encode().hex():
        raise RuntimeError('The brightness controller did not confirm its preferred hotspot.')
    return {'ok': True, 'configured': True, 'preferredSsid': ssid,
            'message': 'Pi hotspot saved on the XIAO; home Wi-Fi and controller identity preserved.'}


class SerialController:
    def __init__(self, port):
        self.fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            tty.setraw(self.fd)
            attrs = termios.tcgetattr(self.fd)
            attrs[4] = attrs[5] = termios.B115200
            termios.tcsetattr(self.fd, termios.TCSANOW, attrs)
        except BaseException:
            os.close(self.fd)
            raise

    def query(self, command):
        pending = (command + '\n').encode()
        while pending:
            if not select.select([], [self.fd], [], 2)[1]:
                raise RuntimeError('XIAO USB write timed out.')
            pending = pending[os.write(self.fd, pending):]
        result = bytearray()
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if select.select([self.fd], [], [], 0.2)[0]:
                try:
                    result.extend(os.read(self.fd, 4096))
                except BlockingIOError:
                    continue
                if len(result) > 16384:
                    raise RuntimeError('Unexpected XIAO serial response.')
            elif result.endswith(b'\n'):
                break
        return result.decode(errors='replace')

    def close(self):
        os.close(self.fd)


def wifi_settings():
    value = json.loads(SETTINGS.read_text())
    if NETWORK.exists():
        value.update(json.loads(NETWORK.read_text()))
    ssid, password = value.get('ssid'), value.get('password')
    if not isinstance(ssid, str) or not 1 <= len(ssid.encode()) <= 32 or '\0' in ssid:
        raise ValueError('The Pi has no saved Wi-Fi name for USB setup.')
    if not isinstance(password, str) or '\0' in password or (password and not (
            8 <= len(password.encode()) <= 63 or re.fullmatch(r'[0-9a-fA-F]{64}', password))):
        raise ValueError('The Pi has no supported saved Wi-Fi password for USB setup.')
    try:
        uuid = subprocess.run(['nmcli', '-e', 'no', '-g', 'GENERAL.CON-UUID', 'device', 'show', 'wlan0'],
                              capture_output=True, text=True, check=True, timeout=5).stdout.strip()
        if not uuid or uuid == '--':
            raise RuntimeError('Join the intended Wi-Fi on the Pi before provisioning the XIAO.')
        active = subprocess.run(['nmcli', '-e', 'no', '-g', '802-11-wireless.ssid', 'connection', 'show', 'uuid', uuid],
                                capture_output=True, text=True, check=True, timeout=5).stdout.rstrip('\n')
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise RuntimeError('Cannot read the Pi current Wi-Fi for XIAO USB setup.') from error
    if active != ssid:
        raise RuntimeError('The saved accessory Wi-Fi settings differ from the Pi current network.')
    return ssid, password


def provision_usb(port, profile):
    ssid, password = wifi_settings()
    controller = SerialController(port)
    identified = False
    try:
        if IDENTITY not in controller.query('HELP'):
            raise RuntimeError('USB device is not the expected XIAO brightness controller.')
        identified = True
        if 'OFF: both outputs RELEASED; DISARMED' not in controller.query('OFF'):
            raise RuntimeError('XIAO did not confirm released outputs.')
        profile = profile or {'host': HOST, 'token': secrets.token_hex(32)}
        # Keep credentials recoverable even if the USB acknowledgement is lost.
        write_private(PROFILE, profile)
        command = 'PROVISION ' + ssid.encode().hex() + ' ' + (password.encode().hex() or '-') + ' ' + profile['token']
        response = controller.query(command)
        del command, password
        if 'PROVISION: saved; connecting; both outputs RELEASED; DISARMED' not in response:
            raise RuntimeError('XIAO did not acknowledge Wi-Fi setup; the profile has been kept.')
        deadline = time.monotonic() + 35
        while time.monotonic() < deadline:
            response = controller.query('STATUS')
            found = re.search(r'WIFI: CONNECTED; IP=([0-9.]+);', response)
            if found:
                return controller_status(profile, found[1])
            time.sleep(1)
        raise RuntimeError('XIAO did not join the saved Wi-Fi. Check its 2.4 GHz coverage and credentials.')
    finally:
        try:
            if identified:
                controller.query('OFF')
        finally:
            controller.close()


def setup(source=None, usb=None):
    profile = saved_profile(source)
    if usb:
        return provision_usb(usb, profile)
    if not profile:
        raise RuntimeError('Import the controller profile from the previous Pi with --profile, or use --usb for initial setup.')
    write_private(PROFILE, profile)
    return controller_status(profile)


def export_kit(path, profile):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + '.' + secrets.token_hex(6) + '.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    installer = ('#!/bin/sh\nset -eu\n'
                 'DIRECTORY=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
                 'exec python3 "$DIRECTORY/brightness.py" setup --profile "$DIRECTORY/private/brightness.json"\n')
    try:
        with os.fdopen(fd, 'wb') as output, tarfile.open(fileobj=output, mode='w:gz') as archive:
            for name in ('clock-brightness-kit', 'clock-brightness-kit/private'):
                entry = tarfile.TarInfo(name)
                entry.type = tarfile.DIRTYPE
                entry.mode = 0o700
                archive.addfile(entry)
            for name, content, mode in (
                    ('brightness.py', Path(__file__).read_bytes(), 0o700),
                    ('install.sh', installer.encode(), 0o700),
                    ('private/brightness.json', (json.dumps(profile) + '\n').encode(), 0o600)):
                entry = tarfile.TarInfo('clock-brightness-kit/' + name)
                entry.size, entry.mode = len(content), mode
                archive.addfile(entry, io.BytesIO(content))
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('status', help='Read authenticated controller status; no button presses.')
    commands.add_parser('enroll-carplay', help='Save this Pi hotspot on a v5.1 XIAO over authenticated Wi-Fi; requires sudo.')
    install = commands.add_parser('setup', help='Import a saved profile and discover the controller on the existing Wi-Fi.')
    install.add_argument('--profile', type=Path)
    install.add_argument('--usb', help='Provision only the XIAO using the Pi saved Wi-Fi; e.g. /dev/ttyACM0.')
    export = commands.add_parser('export', help='Save private controller credentials for replacement-Pi installation.')
    export.add_argument('--output', type=Path, required=True)
    kit = commands.add_parser('kit', help='Create a private brightness-only installer for another Pi; no Wi-Fi passwords included.')
    kit.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == 'enroll-carplay':
            result = enroll_carplay()
        elif args.command == 'setup':
            result = setup(args.profile, args.usb)
        else:
            profile = saved_profile()
            if not profile:
                raise RuntimeError('Brightness controller is not configured.')
            if args.command in ('export', 'kit'):
                if args.command == 'kit':
                    export_kit(args.output, profile)
                else:
                    write_private(args.output, profile)
                result = {'ok': True, 'message': 'Private brightness ' + args.command + ' saved.', 'file': str(args.output)}
            else:
                result = controller_status(profile)
        print(json.dumps(result))
        return 0
    except (OSError, ValueError, RuntimeError, http.client.HTTPException):
        # USB commands and HTTP headers contain credentials. Never echo exception
        # details or input values into a terminal, journal, or browser response.
        message = ('Hotspot enrollment unavailable. Use Internet mode with the saved brightness profile and a reachable v5.1 dual-Wi-Fi controller.'
                   if args.command == 'enroll-carplay' else
                   'Brightness setup unavailable. Check the saved profile, controller power and Wi-Fi; use a direct USB data cable to provision a new network.')
        print(json.dumps({'ok': False, 'message': message}))
        return 1


if __name__ == '__main__':
    sys.exit(main())
