#!/usr/bin/env python3
"""Launch the current PlayPort/browser services; never invoke a build at boot."""
import argparse
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time
from device_name import device_name

ROOT = Path.home() / '.local/share/round-carplay-pi'
CONFIG = Path.home() / '.config/round-carplay-deploy/settings.json'
NETWORK_FILE = Path('/etc/round-carplay/network.json')
RECORDING_CONFIG = Path('/etc/round-carplay/recording.json')
BLUETOOTH_AUDIO_CONFIG = Path.home() / '.config/wireplumber/wireplumber.conf.d/55-round-carplay-no-audio.conf'


def configure_display_only_audio():
    # WirePlumber's Bluetooth audio profiles are independent of native iAP.
    content = 'wireplumber.profiles = {\n  main = {\n    monitor.bluez = disabled\n  }\n}\n'
    if BLUETOOTH_AUDIO_CONFIG.exists() and BLUETOOTH_AUDIO_CONFIG.read_text() == content:
        return
    BLUETOOTH_AUDIO_CONFIG.parent.mkdir(parents=True, exist_ok=True)
    BLUETOOTH_AUDIO_CONFIG.write_text(content)
    runtime = os.environ.get('XDG_RUNTIME_DIR', f'/run/user/{os.getuid()}')
    env = {**os.environ, 'XDG_RUNTIME_DIR': runtime,
           'DBUS_SESSION_BUS_ADDRESS': os.environ.get('DBUS_SESSION_BUS_ADDRESS', f'unix:path={runtime}/bus')}
    try:
        result = subprocess.run(['systemctl', '--user', 'try-restart', 'wireplumber.service'],
                                env=env, capture_output=True, timeout=15)
        if result.returncode:
            print('Bluetooth audio policy saved; it will load when the user audio service starts.', flush=True)
    except (OSError, subprocess.TimeoutExpired):
        print('Bluetooth audio policy saved; audio service restart was unavailable.', flush=True)


def load():
    return json.loads(CONFIG.read_text())


def configure():
    old = load() if CONFIG.exists() else {}
    ssid = input(f"Wi-Fi name [{old.get('ssid', '')}]: ").strip() or old.get('ssid', '')
    password = getpass.getpass('Wi-Fi password (blank keeps saved value): ') or old.get('password', '')
    phone = input(f"iPhone Bluetooth address [{old.get('phone', '')}]: ").strip() or old.get('phone', '')
    if not ssid or not re.fullmatch(r'(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}', phone):
        raise SystemExit('A Wi-Fi name and valid paired iPhone Bluetooth address are required.')
    data = {**old, 'ssid': ssid, 'password': password, 'phone': phone,
            'token': old.get('token') or secrets.token_hex(32)}
    CONFIG.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = CONFIG.with_suffix('.tmp')
    temporary.write_text(json.dumps(data, indent=2) + '\n')
    temporary.chmod(0o600)
    temporary.replace(CONFIG)
    print('Saved private configuration. Start phone pairing from dashboard Settings.')


def lan_address():
    """Resolve at each start; never bake the Mac's old DHCP address into Pi."""
    for _ in range(60):
        wifi = subprocess.run(['ip', '-j', '-4', 'address', 'show', 'dev', 'wlan0'], capture_output=True, text=True)
        try:
            for info in json.loads(wifi.stdout)[0].get('addr_info', []):
                if info.get('scope') == 'global':
                    return info['local']
        except (ValueError, IndexError):
            pass
        result = subprocess.run(['ip', '-j', '-4', 'route', 'get', '1.1.1.1'], capture_output=True, text=True)
        try:
            address = json.loads(result.stdout)[0]['prefsrc']
            if not address.startswith('127.'):
                return address
        except (ValueError, KeyError, IndexError):
            pass
        time.sleep(1)
    raise SystemExit('No LAN address after 60 seconds; check network connection.')


def wifi_channel():
    # An AP does not appear as an IN-USE result in a scan of other networks.
    info = subprocess.run(['iw', 'dev', 'wlan0', 'info'], capture_output=True, text=True)
    channel = re.search(r'\bchannel\s+(\d+)\s+\(', info.stdout)
    if channel:
        return channel.group(1)
    result = subprocess.run(['nmcli', '-t', '-f', 'IN-USE,CHAN', 'device', 'wifi', 'list', '--rescan', 'no'],
                            capture_output=True, text=True)
    match = re.search(r'^\*:(\d+)$', result.stdout, re.MULTILINE)
    return match.group(1) if match else '0'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('service', choices=['configure', 'name', 'host', 'backend', 'kiosk'])
    args = parser.parse_args()
    if args.service == 'configure':
        configure()
        return
    if args.service == 'name':
        print(device_name(load() if CONFIG.exists() else {}))
        return
    data = load()
    current = ROOT / 'current'
    env = os.environ.copy()
    if args.service == 'host':
        configure_display_only_audio()
        if NETWORK_FILE.exists():
            data.update(json.loads(NETWORK_FILE.read_text()))
        os.chdir(current / 'playport')
        env['PLAYPORT_WIFI_PASSPHRASE'] = data['password']
        env['PLAYPORT_OUTBOUND_HOLD_FILE'] = str(ROOT / 'state/phone-connect-hold')
        # A button request belongs only to this host lifetime, never the next boot.
        retry = ROOT / 'state/phone-retry-request'
        retry.unlink(missing_ok=True)
        env['PLAYPORT_RETRY_FILE'] = str(retry)
        # Expose the local opt-in control only. A new host always starts with GPS off.
        env['PLAYPORT_ENABLE_PARKED_DEMO'] = '1'
        # Limit heap on the 1GB Pi; these are initial budgets, not Pi benchmarks.
        env.setdefault('JAVA_OPTS', '-Xms32m -Xmx256m -XX:ActiveProcessorCount=2 -XX:+UseSerialGC -XX:TieredStopAtLevel=1')
        try: recording = json.loads(RECORDING_CONFIG.read_text()).get('enabled') is True
        except (OSError, ValueError): recording = False
        if recording:
            env['JAVA_OPTS'] += ' -Dorg.slf4j.simpleLogger.defaultLogLevel=debug -Dorg.slf4j.simpleLogger.showDateTime=true -Dorg.slf4j.simpleLogger.dateTimeFormat=yyyy-MM-dd_HH:mm:ss.SSS'
        # An old saved PlayPort config may omit its passphrase. A fresh ephemeral
        # config is written from our private settings on every start; identity,
        # pairing keys and TLS stay in the persistent state directory.
        state = ROOT / 'state/playport'
        state.mkdir(parents=True, exist_ok=True, mode=0o700)
        (state / 'config.json').write_text(json.dumps({'wifiPassphrase': data['password']}))
        (state / 'config.json').chmod(0o600)
        command = [str(current / 'playport/bin/server'), '--device-name', device_name(data), '--wireless', '--round',
                   '--diameter', '512', '--ui-scale', '100', '--main-render-scale', '100',
                   '--fps', '60', '--no-audio', '--wifi-ssid', data['ssid'], '--bt-address', data['phone'],
                   '--wifi-channel', wifi_channel(),
                   '--bt-bridge', str(current / 'playport/linux/bt-bridge/bt-bridge'),
                   '--bind', lan_address(), '--mdns', 'jmdns',
                   '--identity-dir', str(ROOT / 'private/identity'),
                   '--state-dir', str(state), '--token', data['token']]
        # Share the PlayPort systemd cgroup so updates/restarts also terminate
        # the pairing worker. Its lock prevents duplicate pairing attempts.
        subprocess.Popen([sys.executable, str(current / 'deploy/phone.py')], env=env)
    elif args.service == 'backend':
        env.update({'NODE_ENV': 'production', 'NODE_OPTIONS': '--max-old-space-size=128',
                    'ROUND_CARPLAY_DEPLOYMENT': 'playport-pi', 'ROUND_CARPLAY_PORT': '4000',
                    'ROUND_CARPLAY_UI_DIR': str(current / 'dashboard/ui'),
                    'ROUND_CARPLAY_DATA_DIR': str(ROOT / 'state/dashboard'),
                    'PLAYPORT_WS_URL': 'wss://127.0.0.1:8080/ws?token=' + data['token'],
                    'PLAYPORT_ALLOW_SELF_SIGNED': '1',
                    'CN5_BRIGHTNESS_PROFILE': str(ROOT / 'private/brightness.json')})
        release_file = current / 'release.json'
        if release_file.exists():
            env['ROUND_CARPLAY_VERSION'] = json.loads(release_file.read_text())['version']
        command = ['/usr/bin/node', str(current / 'dashboard/backend.cjs')]
    else:
        import urllib.request
        for _ in range(60):
            try:
                with urllib.request.urlopen('http://127.0.0.1:4000/health', timeout=1) as response:
                    if json.load(response).get('playportConfigured'):
                        break
            except (OSError, ValueError):
                pass
            time.sleep(1)
        else:
            raise SystemExit('Dashboard health check failed')
        # Work around intermittent white clock/menu tiles seen on CM4. Override
        # Debian's forced GPU rasterization while retaining GL/video acceleration.
        # Keep Cage in charge of the logind session. Its client monitors only
        # the browser and exits with it so systemd can restart just the kiosk.
        command = ['/usr/bin/cage', '-s', '--', sys.executable, str(current / 'deploy/kiosk_watchdog.py'),
                   '/usr/bin/chromium', '--ozone-platform=wayland',
                   '--disable-gpu-rasterization',
                   # Use the UVC device directly. An unattended Wayland kiosk
                   # cannot answer the PipeWire camera portal dialog.
                   '--disable-features=EyeDropper,WebRtcPipeWireCamera',
                   '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream',
                   '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble',
                   '--disable-notifications', '--password-store=basic',
                   '--user-data-dir=' + str(ROOT / 'state/chromium'),
                   '--kiosk', '--app=http://127.0.0.1:4000/']
    os.execvpe(command[0], command, env)


if __name__ == '__main__':
    main()
