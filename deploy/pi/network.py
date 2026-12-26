#!/usr/bin/env python3
"""Fixed NetworkManager operations for the local kiosk. Passwords use stdin."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid as uuidlib

NETWORK_FILE = Path('/etc/round-carplay/network.json')
USER_FILE = Path('/etc/round-carplay/pi-user')
INTERFACE = 'wlan0'
PENDING_RESTART = Path('/run/round-carplay-network-restart-pending')
MODE_FILE = Path('/etc/round-carplay/wifi-mode.json')
CAR_PROFILE = Path('/etc/NetworkManager/system-connections/round-carplay-car.nmconnection')
CAR_ADDRESS = '10.42.0.1'
INTERNET_MODE = Path('/etc/round-carplay/internet-mode')
MODE_LOCK = Path('/run/lock/round-carplay-network.lock')
PHONE_WARMUP = 'round-carplay-phone-warmup.service'


def diagnostic(event, detail=None):
    """Best-effort technical trace; stdin, credentials and command output are excluded."""
    try:
        config = json.loads(Path('/etc/round-carplay/recording.json').read_text())
        if not config.get('enabled'): return
        path = Path('/var/log/round-carplay-recordings') / ('operations-'+config['id']+'.jsonl')
        row = {'traceId': config['id'], 'wallMs': time.time()*1000, 'monoMs': time.monotonic()*1000,
               'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
               'source': 'network', 'event': event, 'detail': detail or {}}
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'a') as stream: stream.write(json.dumps(row)+'\n')
    except (OSError, ValueError, KeyError): pass


def write_private(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.' + path.name + '-')
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write(data if isinstance(data, str) else json.dumps(data) + '\n')
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def mode_config():
    return json.loads(MODE_FILE.read_text()) if MODE_FILE.exists() else {'mode': 'internet'}


def car_ssid():
    try:
        serial = Path('/proc/device-tree/serial-number').read_text().strip('\0\r\n ').lower()
    except OSError:
        serial = ''
    if not re.fullmatch(r'[0-9a-f]{6,}', serial):
        raise RuntimeError('Cannot identify this Pi for its private CarPlay network')
    return 'clock-' + serial[-6:]


def prepare_car_profile():
    config = mode_config()
    if config.get('carUuid') and CAR_PROFILE.exists():
        return config
    config.update({'carUuid': str(uuidlib.uuid4()), 'carSsid': car_ssid(),
                   'carPassword': secrets.token_urlsafe(24)})
    current = active_uuid()
    if current and nm('-g', '802-11-wireless.mode', 'connection', 'show', 'uuid', current) == 'infrastructure':
        config['internetUuid'] = current
        config['internetSsid'] = nm('-e', 'no', '-g', '802-11-wireless.ssid', 'connection', 'show', 'uuid', current)
    # Root-only keyfile: credentials never appear in a process argument, UI or log.
    write_private(CAR_PROFILE, f'''[connection]
id=RoundCarPlay-car
uuid={config['carUuid']}
type=wifi
interface-name={INTERFACE}
autoconnect=false
autoconnect-priority=999
autoconnect-retries=0

[wifi]
mode=ap
ssid={config['carSsid']}
band=bg
channel=6
cloned-mac-address=permanent
powersave=2

[wifi-security]
key-mgmt=wpa-psk
proto=rsn;
pairwise=ccmp;
group=ccmp;
psk={config['carPassword']}

[ipv4]
method=shared
address1={CAR_ADDRESS}/24
never-default=true

[ipv6]
method=disabled
''')
    nm('connection', 'load', str(CAR_PROFILE))
    write_private(MODE_FILE, config)
    return config


def mode_status():
    config = mode_config()
    current = active_uuid()
    target = config.get('carUuid') if config['mode'] == 'carplay' else config.get('internetUuid')
    with MODE_LOCK.open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            switching = False
        except BlockingIOError:
            switching = True
    return {'available': True, 'mode': config['mode'],
            'connected': bool(current and (current == target if target else True)),
            'switching': switching,
            'carSsid': config.get('carSsid', ''), 'internetSsid': config.get('internetSsid', ''),
            'ipAddresses': addresses()}


def mode_priorities(config, mode):
    if config.get('carUuid'):
        nm('connection', 'modify', 'uuid', config['carUuid'],
           'connection.autoconnect', 'yes' if mode == 'carplay' else 'no',
           'connection.autoconnect-priority', '999')
    if config.get('internetUuid'):
        nm('connection', 'modify', 'uuid', config['internetUuid'],
           'connection.autoconnect', 'yes', 'connection.autoconnect-priority', '950')


def remember_internet(current, ssid):
    if MODE_FILE.exists():
        config = mode_config()
        config.update({'mode': 'internet', 'internetUuid': current, 'internetSsid': ssid})
        mode_priorities(config, 'internet')
        write_private(MODE_FILE, config)


def saved_phone(home):
    settings = home / '.config/round-carplay-deploy/settings.json'
    phone = json.loads(settings.read_text()).get('phone')
    if isinstance(phone, str) and re.fullmatch(r'(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}', phone):
        return phone


def disconnect_phone_transport():
    """End the old link without removing the saved pairing."""
    try:
        account = pwd.getpwnam(USER_FILE.read_text().strip())
        phone = saved_phone(Path(account.pw_dir))
    except (OSError, ValueError, KeyError, AttributeError):
        return
    if not phone:
        return
    try:
        run('bluetoothctl', '--timeout', '5', 'disconnect', phone, timeout=8)
    except (RuntimeError, subprocess.TimeoutExpired):
        pass  # A phone which is already disconnected needs no cleanup.


def phone_can_warm(phone):
    """Fail closed unless BlueZ confirms the saved, idle and authorized device."""
    import dbus
    bus = dbus.SystemBus()
    manager = dbus.Interface(bus.get_object('org.bluez', '/'), 'org.freedesktop.DBus.ObjectManager')
    objects = manager.GetManagedObjects(timeout=2)
    device = objects.get('/org/bluez/hci0/dev_' + phone.upper().replace(':', '_'), {}).get('org.bluez.Device1', {})
    return (all(device.get(key) for key in ('Paired', 'Bonded', 'Trusted'))
            and not device.get('Connected', True) and not device.get('Blocked', True))


def warm_phone():
    """Overlap one Bluetooth page with hotspot setup. PlayPort still owns iAP."""
    home = Path.home()
    state = home / '.local/share/round-carplay-pi/state'

    def enrolling():
        return (state / 'phone-connect-hold').exists() or (state / 'phone-pair-request').exists()

    start = time.monotonic()
    try:
        phone = saved_phone(home)
        if not phone or not phone_can_warm(phone) or enrolling():
            return
        # SDP is PSM 1. Send no data, open no CarPlay profile and never issue
        # Device.Disconnect. The authenticated profile can reuse the radio link.
        with socket.socket(socket.AF_BLUETOOTH, socket.SOCK_SEQPACKET, socket.BTPROTO_L2CAP) as link:
            link.settimeout(6)
            link.connect((phone, 1))
            print(f'Saved phone Bluetooth link ready after {time.monotonic()-start:.2f}s', flush=True)
            deadline = start + 16
            while not enrolling():
                # Drop our socket shortly after PlayPort starts, before its first
                # 8s timeout checks Connected. Never mask a stalled iAP attempt.
                now = time.monotonic()
                if not INTERNET_MODE.exists():
                    deadline = min(deadline, now + 5)
                if now >= deadline or select.select([link], [], [], min(.25, deadline-now))[0]:
                    break
    except Exception as error:
        # The native bridge handles all retries, including absent phones.
        print(f'Saved phone warmup skipped after {time.monotonic()-start:.2f}s '
              f'({type(error).__name__}, errno={getattr(error, "errno", None)})', flush=True)


def phone_warmup_service(start):
    """Run outside the mode lock and without access to the root Wi-Fi secrets."""
    try:
        if start:
            account = pwd.getpwnam(USER_FILE.read_text().strip())
            if not account.pw_uid:
                return
            run('systemd-run', '--collect', '--unit=' + PHONE_WARMUP, '--uid=' + str(account.pw_uid),
                '--property=RuntimeMaxSec=18s', '--property=TimeoutStopSec=1s',
                '/usr/local/sbin/round-carplay-network', 'warm-phone', timeout=3)
        else:
            run('systemctl', 'stop', PHONE_WARMUP, timeout=3)
    except (OSError, KeyError, RuntimeError, subprocess.TimeoutExpired):
        # Optional optimization. A finished transient unit is already unloaded.
        pass


def apply_host_policy():
    mode = mode_config()['mode']
    if mode == 'internet':
        write_private(INTERNET_MODE, 'CarPlay is paused in Internet mode.\n')
        PENDING_RESTART.unlink(missing_ok=True)
    else:
        INTERNET_MODE.unlink(missing_ok=True)
        ensure_bluetooth_connectable()
    run('systemctl', '--no-block', 'stop' if mode == 'internet' else 'start',
        'round-carplay-playport.service', timeout=10)


def set_mode(mode):
    if mode not in ('carplay', 'internet'):
        raise ValueError('Choose CarPlay or Internet mode')
    config = prepare_car_profile()
    diagnostic('mode.requested', {'target': mode, 'previous': config.get('mode')})
    previous = active_uuid()
    old_config = dict(config)
    if previous and previous != config['carUuid']:
        if nm('-g', '802-11-wireless.mode', 'connection', 'show', 'uuid', previous) == 'infrastructure':
            config['internetUuid'] = previous
            config['internetSsid'] = nm('-e', 'no', '-g', '802-11-wireless.ssid', 'connection', 'show', 'uuid', previous)
    target = config['carUuid'] if mode == 'carplay' else config.get('internetUuid')
    if not target:
        raise RuntimeError('Choose an internet network in Settings → Wi-Fi first')
    if previous == target and config['mode'] == mode:
        apply_host_policy()
        return {**mode_status(), 'ok': True, 'message': 'Already using ' + mode + ' mode.'}
    run('systemctl', 'stop', 'round-carplay-playport.service', timeout=25)
    entering = mode == 'carplay' and old_config.get('mode') == 'internet'
    try:
        # The previous session was torn down on exit to Internet mode. Do
        # not disconnect an incoming phone just as we start CarPlay again.
        if not entering:
            phone_warmup_service(False)
            disconnect_phone_transport()
        mode_priorities(config, mode)
        if entering:
            phone_warmup_service(True)
        nm('--wait', '30', 'connection', 'up', 'uuid', target, 'ifname', INTERFACE)
        if active_uuid() != target:
            raise RuntimeError('The requested Wi-Fi mode did not activate')
        # Persist before sync so the AP is recognized as our own profile.
        config['mode'] = mode
        write_private(MODE_FILE, config)
        sync_network(restart=False)
        diagnostic('mode.activated', {'target': mode, 'uuid': target})
        PENDING_RESTART.unlink(missing_ok=True)
        return {**mode_status(), 'ok': True, 'message':
                'CarPlay mode ready. The iPhone reconnects to the Pi’s Wi-Fi.' if mode == 'carplay' else
                'Internet mode ready. CarPlay is paused; updates and home-network access are available.'}
    except (RuntimeError, subprocess.TimeoutExpired):
        if entering:
            phone_warmup_service(False)
        diagnostic('mode.rollback', {'target': mode, 'restoring': old_config.get('mode')})
        write_private(MODE_FILE, old_config)
        mode_priorities(old_config, old_config['mode'])
        restored = False
        if previous:
            try:
                nm('--wait', '20', 'connection', 'up', 'uuid', previous, 'ifname', INTERFACE, timeout=25)
                sync_network(restart=False)
                restored = True
            except (RuntimeError, subprocess.TimeoutExpired):
                pass
        return {**mode_status(), 'ok': False, 'message': 'Could not switch Wi-Fi mode. ' +
                ('Restored the previous connection.' if restored else 'Use Settings → Wi-Fi to reconnect.')}
    finally:
        apply_host_policy()


def recover_network():
    config = mode_config()
    target = config.get('carUuid') if config['mode'] == 'carplay' else config.get('internetUuid')
    current = active_uuid()
    if target and current != target:
        nm('--wait', '20', 'connection', 'up', 'uuid', target, 'ifname', INTERFACE, timeout=25)
    elif not current:
        nm('--wait', '20', 'device', 'connect', INTERFACE, timeout=25)
    sync_network()


def prepare_boot():
    # The systemd condition also prevents backend Wants/recovery from starting
    # the host on a maintenance network after a reboot.
    if mode_config()['mode'] == 'internet':
        write_private(INTERNET_MODE, 'CarPlay is paused in Internet mode.\n')
    else:
        INTERNET_MODE.unlink(missing_ok=True)
    if MODE_FILE.exists():
        # Restore the explicit role before PlayPort reads Wi-Fi credentials,
        # and clear the previous phone transport without deleting its bond.
        recover_network()
        if mode_config()['mode'] == 'carplay':
            disconnect_phone_transport()
            ensure_bluetooth_connectable()


def ensure_bluetooth_connectable():
    """Allow the saved phone to initiate a link without opening new pairing."""
    try:
        import dbus
        bus = dbus.SystemBus()
        manager = dbus.Interface(bus.get_object('org.bluez', '/'), 'org.freedesktop.DBus.ObjectManager')
        for path, interfaces in manager.GetManagedObjects(timeout=3).items():
            adapter = interfaces.get('org.bluez.Adapter1', {})
            if not adapter.get('Powered'): continue
            if 'Connectable' not in adapter: break
            if not adapter['Connectable']:
                props = dbus.Interface(bus.get_object('org.bluez', path), 'org.freedesktop.DBus.Properties')
                props.Set('org.bluez.Adapter1', 'Connectable', True, timeout=3)
                diagnostic('bluetooth.connectable', {'adapter': str(path)})
            return True
    except Exception:
        pass  # Older BlueZ does not expose Adapter1.Connectable over D-Bus.
    try:
        run('btmgmt', '--index', '0', 'connectable', 'on', timeout=5)
        diagnostic('bluetooth.connectable', {'adapter': 'hci0', 'via': 'management'})
        return True
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        print('Bluetooth incoming connection setting unavailable; outbound retries remain enabled.', flush=True)
        return False


def run(*args, input=None, timeout=40):
    started = time.monotonic()
    operation = uuidlib.uuid4().hex[:12]
    diagnostic('command.begin', {'operation': operation, 'argv': args, 'timeout': timeout})
    try:
        result = subprocess.run(args, input=input, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as error:
        diagnostic('command.error', {'operation': operation, 'error': type(error).__name__, 'durationMs': (time.monotonic()-started)*1000})
        raise
    diagnostic('command.end', {'operation': operation, 'code': result.returncode, 'durationMs': (time.monotonic()-started)*1000})
    if result.returncode:
        raise RuntimeError('Network command failed; check network availability and password')
    return result.stdout.rstrip('\n')


def nm(*args, **kwargs):
    return run('nmcli', *args, **kwargs)


def fields(line):
    result, escaped = [''], False
    for char in line:
        if escaped:
            result[-1] += char
            escaped = False
        elif char == '\\':
            escaped = True
        elif char == ':':
            result.append('')
        else:
            result[-1] += char
    return result


def active_uuid():
    value = nm('-e', 'no', '-g', 'GENERAL.CON-UUID', 'device', 'show', INTERFACE)
    return value if value and value != '--' else None


def saved_profiles():
    profiles = []
    for line in nm('-t', '-f', 'UUID,TYPE', 'connection', 'show').splitlines():
        uuid, kind = fields(line)[:2]
        if kind != '802-11-wireless':
            continue
        ssid = nm('-e', 'no', '-g', '802-11-wireless.ssid', 'connection', 'show', 'uuid', uuid)
        timestamp = nm('-g', 'connection.timestamp', 'connection', 'show', 'uuid', uuid)
        profiles.append({'uuid': uuid, 'ssid': ssid, 'timestamp': int(timestamp or 0)})
    return sorted(profiles, key=lambda item: item['timestamp'], reverse=True)


def addresses():
    devices = json.loads(run('ip', '-j', '-4', 'address', 'show'))
    return [{'interface': d['ifname'], 'address': a['local']} for d in devices
            for a in d.get('addr_info', []) if a.get('scope') == 'global']


def snapshot(scan=True):
    if scan:
        try:
            nm('--wait', '10', 'device', 'wifi', 'rescan', 'ifname', INTERFACE, timeout=15)
        except (RuntimeError, subprocess.TimeoutExpired):
            pass  # A scan must never disconnect a working connection.
    saved = {p['ssid'] for p in saved_profiles()}
    networks = {}
    output = nm('-t', '-e', 'yes', '-f', 'IN-USE,SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list',
                'ifname', INTERFACE, '--rescan', 'no')
    for line in output.splitlines():
        if not line:
            continue
        used, ssid, signal, security = fields(line)
        if not ssid:
            continue
        item = {'ssid': ssid, 'signal': int(signal or 0), 'security': '' if security == '--' else security,
                'connected': used == '*', 'saved': ssid in saved}
        previous = networks.get(ssid)
        if previous is None or item['connected'] or item['signal'] > previous['signal']:
            networks[ssid] = item
    return {'available': True, 'networks': sorted(networks.values(), key=lambda n: (not n['connected'], -n['signal'])),
            'ipAddresses': addresses()}


def carplay_active():
    # During boot the phone can be streaming before the status API is ready.
    # Only an explicit idle response permits the recovery timer to restart it.
    try:
        with urllib.request.urlopen('https://127.0.0.1:8080/api/status', timeout=2,
                                    context=ssl._create_unverified_context()) as response:
            return json.load(response).get('sessionActive') is not False
    except (OSError, ValueError, AttributeError):
        return True


def sync_network(restart=True):
    uuid = active_uuid()
    if not uuid:
        return False
    ssid = nm('-e', 'no', '-g', '802-11-wireless.ssid', 'connection', 'show', 'uuid', uuid)
    mode = nm('-g', '802-11-wireless.mode', 'connection', 'show', 'uuid', uuid)
    if mode != 'infrastructure' and not (mode == 'ap' and uuid == mode_config().get('carUuid')):
        return False
    try:
        password = nm('-e', 'no', '--show-secrets', '-g', '802-11-wireless-security.psk',
                      'connection', 'show', 'uuid', uuid)
    except RuntimeError:
        password = ''  # Open networks have no security setting.
    if password == '--':
        password = ''
    properties = nm('-g', '802-11-wireless.powersave,connection.autoconnect,connection.autoconnect-retries',
                    'connection', 'show', 'uuid', uuid).splitlines()
    # nmcli prints either "2 (disable)" or "disable" depending on its version.
    # Rewriting the same profile on every recovery tick creates new Wi-Fi events.
    values = [value.split(' ')[0] for value in properties]
    if len(values) != 3 or values[0] not in ('2', 'disable') or values[1:] != ['yes', '0']:
        nm('connection', 'modify', 'uuid', uuid, '802-11-wireless.powersave', '2',
           'connection.autoconnect', 'yes', 'connection.autoconnect-retries', '0')
    try:
        if 'Power save: off' not in run('iw', 'dev', INTERFACE, 'get', 'power_save', timeout=5):
            run('iw', 'dev', INTERFACE, 'set', 'power_save', 'off', timeout=5)
    except (RuntimeError, subprocess.TimeoutExpired):
        pass
    ips = [a['address'] for a in addresses() if a['interface'] == INTERFACE]
    if not ips:
        raise RuntimeError('Wi-Fi has no IPv4 address yet')
    data = {'ssid': ssid, 'password': password, 'address': ips[0]}
    old = json.loads(NETWORK_FILE.read_text()) if NETWORK_FILE.exists() else None
    changed = data != old
    if changed:
        account = pwd.getpwnam(USER_FILE.read_text().strip())
        # Only a fixed root-owned directory is written by this privileged helper.
        fd, temporary = tempfile.mkstemp(dir=NETWORK_FILE.parent, prefix='.network-')
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream)
        os.chmod(temporary, 0o640)
        os.chown(temporary, 0, account.pw_gid)
        os.replace(temporary, NETWORK_FILE)
        if restart and mode != 'ap' and not INTERNET_MODE.exists():
            PENDING_RESTART.touch(mode=0o600, exist_ok=True)
    # Only the Pi's own AP reaches this point. Its fixed profile is synced before
    # the explicit mode switch starts PlayPort. The status API still reports
    # idle during Bluetooth / DHCP handoff, so a delayed restart would tear it
    # down. Keep refreshed metadata for the next launch and drop stale requests.
    if mode == 'ap':
        PENDING_RESTART.unlink(missing_ok=True)
        return changed
    # The recovery timer also runs during active CarPlay. Restarting PlayPort
    # here kills its AirPlay streams even if only Wi-Fi metadata changed.
    # Keep the pending marker and let the next timer tick restart when idle.
    if INTERNET_MODE.exists():
        PENDING_RESTART.unlink(missing_ok=True)
    elif restart and PENDING_RESTART.exists() and not carplay_active():
        run('systemctl', '--no-block', 'try-restart', 'round-carplay-playport.service', timeout=10)
        PENDING_RESTART.unlink(missing_ok=True)
    return changed


def connect(request):
    ssid, password = request.get('ssid'), request.get('password', '')
    if not isinstance(ssid, str) or not 1 <= len(ssid.encode()) <= 32 or any(c in ssid for c in '\0\r\n'):
        raise ValueError('Enter a Wi-Fi name of 1–32 bytes')
    if not isinstance(password, str) or len(password.encode()) > 128 or any(c in password for c in '\0\r\n'):
        raise ValueError('Invalid Wi-Fi password')
    previous = active_uuid()
    saved = next((p for p in saved_profiles() if p['ssid'] == ssid), None)
    run('systemctl', 'stop', 'round-carplay-playport.service', timeout=25)
    created = None
    try:
        phone_warmup_service(False)
        disconnect_phone_transport()
        if saved and not password:
            nm('--wait', '30', 'connection', 'up', 'uuid', saved['uuid'], 'ifname', INTERFACE)
        else:
            # NetworkManager's secret agent receives the password on stdin,
            # never through command arguments or the renderer's saved settings.
            name = 'RoundCarPlay-' + hashlib.sha256(ssid.encode()).hexdigest()[:12]
            name += '-' + str(time.time_ns())
            nm('connection', 'add', 'type', 'wifi', 'ifname', INTERFACE, 'con-name', name,
               'ssid', ssid, 'connection.autoconnect', 'no')
            created = nm('-g', 'connection.uuid', 'connection', 'show', 'id', name)
            if password:
                nm('connection', 'modify', 'uuid', created, 'wifi-sec.key-mgmt', 'wpa-psk')
            nm('--ask', '--wait', '30', 'connection', 'up', 'uuid', created, 'ifname', INTERFACE,
               input=password + '\n' if password else None)
        current = active_uuid()
        if not current:
            raise RuntimeError('The network did not connect')
        nm('connection', 'modify', 'uuid', current, 'connection.autoconnect-priority', '100')
        sync_network(restart=False)
        remember_internet(current, ssid)
        return {'ok': True, 'message': f'Connected to {ssid}. CarPlay is paused in Internet mode.', 'ipAddresses': addresses()}
    except (RuntimeError, subprocess.TimeoutExpired):
        restored = False
        if previous:
            try:
                nm('--wait', '20', 'connection', 'up', 'uuid', previous, 'ifname', INTERFACE, timeout=25)
                sync_network(restart=False)
                restored = True
            except (RuntimeError, subprocess.TimeoutExpired):
                pass
        if created:
            try:
                nm('connection', 'delete', 'uuid', created)
            except RuntimeError:
                pass
        return {'ok': False, 'message': 'Could not join the network. ' + (
            'Restored the previous connection.' if restored else 'Check the network name and password, then retry.'),
            'ipAddresses': addresses()}
    finally:
        apply_host_policy()


def main():
    if sys.argv[1:] == ['warm-phone'] and os.geteuid() != 0:
        warm_phone()
        return
    if os.geteuid() != 0 or len(sys.argv) != 2 or sys.argv[1] not in ('scan', 'connect', 'sync', 'recover', 'boot', 'status', 'mode', 'carplay', 'internet'):
        raise SystemExit('Use the installed privileged network helper')
    command = sys.argv[1]
    if command == 'scan':
        print(json.dumps(snapshot()))
        return
    if command == 'status':
        print(json.dumps(mode_status()))
        return
    with MODE_LOCK.open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if command == 'connect':
            request = json.loads(sys.stdin.read(4097))
            print(json.dumps(connect(request)))
        elif command in ('mode', 'carplay', 'internet'):
            mode = json.loads(sys.stdin.read(4097)).get('mode') if command == 'mode' else command
            print(json.dumps(set_mode(mode)))
        elif command == 'recover':
            recover_network()
        elif command == 'boot':
            prepare_boot()
        else:
            sync_network()


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
