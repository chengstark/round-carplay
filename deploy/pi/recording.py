#!/usr/bin/env python3
"""Independent, bounded Pi flight recorder and offline visual/event replay."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import math
import signal
import sqlite3
import ssl
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
import urllib.request
import uuid

ROOT = Path('/var/log/round-carplay-recordings')
CONFIG = Path('/etc/round-carplay/recording.json')
STATUS = Path('/run/round-carplay-recording.json')
USER = Path('/etc/round-carplay/pi-user')
SERVICE = 'round-carplay-recording.service'
SECRET_KEY = re.compile(r'password|passphrase|token|secret|credential|authorization|private.?key|link.?key|passkey|\bpsk\b|\bltk\b|\birk\b', re.I)
UNITS = ['NetworkManager.service', 'bluetooth.service', 'round-carplay-playport.service',
         'round-carplay-backend.service', 'round-carplay-browser-kiosk.service',
         'round-carplay-network-prepare.service', 'round-carplay-network-recover.service',
         'round-carplay-network-sync.service', 'round-carplay-apply-update.service',
         'systemd-logind.service', 'polkit.service', SERVICE]


def atomic(path, value, mode=0o600, gid=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.' + path.name)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(value, stream); stream.write('\n');stream.flush();os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        if gid is not None: os.chown(temporary, 0, gid)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def read(path, default=None):
    try: return json.loads(path.read_text())
    except (OSError, ValueError): return default


class Redactor:
    def __init__(self, paths=()):
        self.paths = paths
        self.secrets = set()
        self.refresh()

    def refresh(self):
        def collect(value):
            if not isinstance(value, dict): return
            for key, item in value.items():
                if SECRET_KEY.search(key) and isinstance(item, str) and len(item) >= 4:
                    self.secrets.add(item)
                elif isinstance(item, dict): collect(item)
        for path in self.paths: collect(read(Path(path), {}))

    def clean(self, value, depth=0):
        if depth > 10: return '[depth limit]'
        if isinstance(value, dict):
            return {k: '[REDACTED]' if SECRET_KEY.search(k) else self.clean(v, depth+1) for k,v in list(value.items())[:200]}
        if isinstance(value, list): return [self.clean(v, depth+1) for v in value[:300]]
        if isinstance(value, str):
            for secret in sorted(self.secrets, key=len, reverse=True):
                value = value.replace(secret, '[REDACTED]')
            value = re.sub(r'(?i)([?&](?:token|password|key|secret)=)[^\s&"\']+', r'\1[REDACTED]', value)
            value = re.sub(r'(?i)((?:password|passphrase|link key|passkey|long term key)\s*[:=]).*', r'\1 [REDACTED]', value)
            value = re.sub(r'(?i)(authorization\s*:).*',r'\1 [REDACTED]',value)
            value = re.sub(r'-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----','[REDACTED PRIVATE KEY]',value)
            # Raw HCI data is retained privately, never in the shareable timeline.
            value = re.sub(r'(?i)(?:[0-9a-f]{2}[ :]){15,}[0-9a-f]{2}|\b[0-9a-f]{32,}\b', '[hex payload redacted]', value)
            return re.sub(r'\x1b\[[0-9;]*m', '', value)[:24000]
        return value


def json_http(url):
    try:
        with urllib.request.urlopen(url, timeout=.6, context=ssl._create_unverified_context()) as response:
            return json.load(response)
    except (OSError, ValueError): return None


def boot_id(value):
    """journald omits UUID hyphens; /proc and application logs include them."""
    try: return str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError): return value


def command(args, timeout=3):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return {'code': p.returncode, 'stdout': p.stdout[:16000], 'stderr': p.stderr[:2000]}
    except (OSError, subprocess.TimeoutExpired) as error: return {'error': type(error).__name__}


class Recorder:
    def __init__(self, config):
        self.config = config
        self.account = pwd.getpwnam(USER.read_text().strip())
        self.home = Path(self.account.pw_dir)
        self.directory = ROOT / config['id']
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.frames = self.directory / 'private/frames'
        self.frames.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.meta = read(self.directory / 'metadata.json', {'schema': 1, 'id': config['id'], 'boots': [], 'events': 0, 'frames': 0, 'recordedSeconds': 0, 'offsets': {}})
        self.boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        if self.boot not in self.meta['boots']: self.meta['boots'].append(self.boot)
        self.start = time.monotonic()
        self.previous_seconds = self.meta['recordedSeconds']
        self.lock = threading.RLock()
        self.stop = threading.Event()
        self.children = []
        self.ui = None
        self.ui_time = 0
        self.redactor = Redactor([self.home / '.config/round-carplay-deploy/settings.json',
            self.home / '.local/share/round-carplay-pi/private/brightness.json',
            Path('/etc/round-carplay/network.json'), Path('/etc/round-carplay/wifi-mode.json')])
        self.stream = (self.directory / 'events.jsonl').open('a', buffering=1)
        os.chmod(self.directory / 'events.jsonl', 0o600)

    def event(self, source, event, detail=None, **timing):
        with self.lock:
            self.meta['events'] += 1
            row = {'schema': 1, 'seq': self.meta['events'], 'wallMs': time.time()*1000,
                   'monoMs': time.monotonic()*1000, 'boot': self.boot, 'source': source,
                   'event': event, 'detail': self.redactor.clean(detail or {}), **timing}
            self.stream.write(json.dumps(row) + '\n')

    def journal(self, kernel=False):
        # Retain a short prelude, rather than replaying the entire earlier boot.
        args = ['journalctl', '-b', '-f', '-o', 'json', '--no-pager', '-n', 'all',
                '--since', '@' + str(int(time.time()) - 30)]
        if kernel: args += ['-k']
        else:
            for unit in UNITS: args += ['-u', unit]
        self.consume(args, 'kernel' if kernel else 'journal', json_lines=True)

    def consume(self, args, source, json_lines=False):
        while not self.stop.is_set():
            try:
                process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
                self.children.append(process)
                self.event('recorder', 'source.started', {'source': source, 'pid': process.pid})
                for line in process.stdout:
                    if self.stop.is_set(): break
                    if json_lines:
                        try:
                            row = json.loads(line)
                            self.event(source, row.get('_SYSTEMD_UNIT', row.get('SYSLOG_IDENTIFIER', 'message')),
                                {'message': row.get('MESSAGE', ''), 'priority': row.get('PRIORITY'),
                                 'pid': row.get('_PID'), 'cursor': row.get('__CURSOR')},
                                boot=boot_id(row.get('_BOOT_ID', self.boot)),
                                wallMs=int(row.get('__REALTIME_TIMESTAMP', time.time()*1e6))/1000,
                                monoMs=int(row.get('__MONOTONIC_TIMESTAMP', time.monotonic()*1e6))/1000)
                        except (ValueError, TypeError): self.event(source, 'unparsed', {'line': line})
                    else: self.event(source, 'line', {'message': line.rstrip()})
                if process.poll() is None: process.terminate()
                try: process.wait(timeout=3)
                except subprocess.TimeoutExpired: process.kill()
                self.event('recorder', 'source.exited', {'source': source, 'code': process.poll()})
            except OSError as error: self.event('recorder', 'source.error', {'source': source, 'error': str(error)})
            self.stop.wait(3)

    def bluetooth(self):
        if not shutil.which('btmon'):
            self.event('recorder', 'source.unavailable', {'source': 'btmon'}); return
        raw = self.directory / ('private/hci-' + self.boot + '-' + str(int(time.time())) + '.btsnoop')
        self.consume(['stdbuf','-oL','-eL','btmon', '-T', '-P', '-w', str(raw)], 'hci')

    def packets(self):
        if not shutil.which('tcpdump'):
            self.event('recorder','source.unavailable',{'source':'packet-headers'});return
        raw=self.directory/('private/network-'+self.boot+'-'+str(int(time.time()))+'.pcap')
        size=max(64,min(65535,int(self.config.get('packetBytes',256))))
        self.consume(['tcpdump','-p','-i','wlan0','-s',str(size),'-U','-w',str(raw)],'packet-headers')

    def capture(self):
        while not self.stop.is_set():
            started = time.monotonic()
            try:
                p = subprocess.run(['runuser', '-u', self.account.pw_name, '--', 'env',
                    'XDG_RUNTIME_DIR=/run/user/' + str(self.account.pw_uid), 'WAYLAND_DISPLAY=wayland-0', 'grim', '-'],
                    capture_output=True, timeout=4)
                if p.returncode == 0 and p.stdout.startswith(b'\x89PNG') and len(p.stdout) < 4*1024*1024:
                    with self.lock:
                        self.meta['frames'] += 1; number = self.meta['frames']
                    name = 'frame-' + str(number).zfill(8) + '.png'
                    temporary = self.frames / (name + '.tmp')
                    temporary.write_bytes(p.stdout); temporary.chmod(0o600); temporary.replace(self.frames / name)
                    # Unknown/stale/private UI is captured privately but omitted from a shareable replay.
                    safe = bool(self.ui and self.ui.get('privateUi') is False and time.time()*1000-self.ui_time < 5000)
                    self.event('screen', 'frame', {'file': name, 'bytes': len(p.stdout), 'safe': safe,
                        'sha256': hashlib.sha256(p.stdout).hexdigest(), 'captureMs': (time.monotonic()-started)*1000})
                else: self.event('screen', 'unavailable', {'code': p.returncode, 'stderr': p.stderr.decode(errors='replace')[:500]})
            except (OSError, subprocess.TimeoutExpired) as error: self.event('screen', 'error', {'error': str(error)})
            self.stop.wait(max(.05, self.config.get('screenSeconds', 1)-(time.monotonic()-started)))

    def application_events(self):
        directory = self.home / '.local/share/round-carplay-pi/diagnostics/events'
        while not self.stop.is_set():
            paths = list(directory.glob(self.config['id'] + '-*.jsonl'))
            paths += [ROOT / ('operations-'+self.config['id']+'.jsonl')]
            for path in paths:
                key = str(path)
                try:
                    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
                    with os.fdopen(fd, 'r') as stream:
                        info = os.fstat(stream.fileno())
                        if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, self.account.pw_uid): continue
                        offset = self.meta['offsets'].get(key, 0)
                        if offset > info.st_size: offset = 0
                        stream.seek(offset)
                        for _ in range(2000):
                            before = stream.tell(); line = stream.readline(131073)
                            if not line: break
                            if not line.endswith('\n'): stream.seek(before); break
                            try:
                                row = json.loads(line)
                                if not isinstance(row,dict): continue
                                if row.get('traceId') not in (None, self.config['id']): continue
                                self.event(row.get('source', 'application'), row.get('event', 'event'), row.get('detail', {}),
                                    wallMs=row.get('wallMs', time.time()*1000), monoMs=row.get('monoMs', time.monotonic()*1000),
                                    boot=row.get('boot', self.boot), id=row.get('id'))
                            except (ValueError, TypeError): self.event('recorder', 'invalid.application-event')
                        with self.lock: self.meta['offsets'][key] = stream.tell()
                except OSError: pass
            self.stop.wait(.2)

    def sample(self):
        count = 0
        phone = read(self.home / '.config/round-carplay-deploy/settings.json', {}).get('phone')
        while not self.stop.is_set():
            started = time.monotonic()
            state = json_http('http://127.0.0.1:4000/api/recording') or {}
            self.ui = state.get('ui'); self.ui_time = state.get('uiUpdatedMs', 0)
            status = json_http('https://127.0.0.1:8080/api/status') or {}
            mode = read(Path('/etc/round-carplay/wifi-mode.json'), {})
            self.event('sample', 'connection', {'mode': mode.get('mode'), 'carSsid': mode.get('carSsid'),
                'internetSsid': mode.get('internetSsid'), 'sessionActive': status.get('sessionActive'),
                'viewers': status.get('viewers'), 'deviceName': status.get('deviceName'), 'ui': self.ui,
                'recordingDropped': state.get('dropped'), 'load': os.getloadavg(),
                'memory': Path('/proc/meminfo').read_text(),
                'services': command(['systemctl','show','round-carplay-playport.service','round-carplay-backend.service',
                    'round-carplay-browser-kiosk.service','-p','Id','-p','ActiveState','-p','MainPID','-p','NRestarts'])})
            if count % 3 == 0:
                self.redactor.refresh()
                for name, args in [('wifi', ['iw','dev','wlan0','info']), ('stations',['iw','dev','wlan0','station','dump']),
                    ('addresses',['ip','-j','address']), ('routes',['ip','-j','route']), ('controller',['bluetoothctl','show'])]:
                    self.event('sample', name, command(args))
                if phone and re.fullmatch(r'(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}', phone):
                    self.event('sample','phone',command(['bluetoothctl','info',phone]))
            if count % 10 == 0:
                self.event('sample','processes',command(['ps','-eo','pid,ppid,comm,pcpu,rss,etime']))
                self.event('sample','power',command(['vcgencmd','get_throttled']))
            count += 1
            self.stop.wait(max(.05,1-(time.monotonic()-started)))

    def run(self):
        self.event('recorder','started',{'version':read(self.home/'.local/share/round-carplay-pi/current/release.json',{}), 'config': self.config})
        targets = [self.journal, lambda:self.journal(True), self.bluetooth, self.packets,
            lambda:self.consume(['busctl','--system','--json=short','monitor','org.bluez'],'bluez-dbus'),
            lambda:self.consume(['stdbuf','-oL','-eL','nmcli','monitor'],'network-monitor'),
            self.capture, self.application_events, self.sample]
        threads = [threading.Thread(target=f, daemon=True) for f in targets]
        for thread in threads: thread.start()
        reason = 'service stopped'
        try:
            while not self.stop.wait(2):
                size = sum(p.stat().st_size for p in self.directory.rglob('*') if p.is_file())
                with self.lock:
                    self.meta['recordedSeconds'] = self.previous_seconds + time.monotonic()-self.start
                    self.stream.flush();os.fsync(self.stream.fileno())
                    atomic(self.directory/'metadata.json', self.meta)
                    atomic(STATUS, {'running':True,'id':self.config['id'],'events':self.meta['events'],
                        'frames':self.meta['frames'],'bytes':size,'recordedSeconds':self.meta['recordedSeconds'],'updatedMs':time.time()*1000},0o644)
                if size > self.config['maxBytes'] or self.meta['recordedSeconds'] > self.config['maxSeconds'] or shutil.disk_usage(ROOT).free<512*1024*1024:
                    reason='recording limit reached'; CONFIG.unlink(missing_ok=True); break
        finally:
            self.stop.set()
            for child in self.children:
                if child.poll() is None: child.terminate()
            for thread in threads: thread.join(timeout=4)
            self.event('recorder','stopped',{'reason':reason})
            self.meta['recordedSeconds'] = self.previous_seconds + time.monotonic()-self.start
            atomic(self.directory/'metadata.json',self.meta)
            atomic(STATUS,{'running':False,'id':self.config['id'],'reason':reason,'events':self.meta['events'],'frames':self.meta['frames'],'updatedMs':time.time()*1000},0o644)
            self.stream.close()


def replay_events(directory, scratch=None):
    """Disk-backed ordering keeps a long capture from exhausting a small Pi."""
    meta = read(directory/'metadata.json', {})
    boots={boot_id(boot):i for i,boot in enumerate(meta.get('boots',[]))}
    with tempfile.TemporaryDirectory(dir=scratch or directory,prefix='.index-') as temporary:
        database=sqlite3.connect(str(Path(temporary)/'events.sqlite'))
        try:
            database.execute('PRAGMA cache_size=-4096')
            database.execute('PRAGMA temp_store=FILE')
            database.execute('CREATE TABLE events (boot INTEGER, mono REAL, ordinal INTEGER, key TEXT UNIQUE, data TEXT)')
            with (directory/'events.jsonl').open() as stream:
                for ordinal,line in enumerate(stream):
                    try: row=json.loads(line)
                    except ValueError: continue
                    if not isinstance(row,dict) or not isinstance(row.get('detail',{}),dict):continue
                    if not isinstance(row.get('monoMs'),(int,float)) or not math.isfinite(row['monoMs']):continue
                    boot=boot_id(row.get('boot','unknown'))
                    if not isinstance(boot,str):continue
                    row['boot']=boot
                    if boot not in boots:boots[boot]=len(boots)
                    key=row.get('detail',{}).get('clientEventId') or row.get('id') or row.get('detail',{}).get('cursor')
                    database.execute('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?)',
                        (boots[boot],row['monoMs'],ordinal,key if isinstance(key,str) else None,json.dumps(row)))
            database.commit()
            previous_boot=None;base=0;offset=0;last=0
            for (text,) in database.execute('SELECT data FROM events ORDER BY boot,mono,ordinal'):
                row=json.loads(text)
                if row.get('boot')!=previous_boot:
                    offset=last+1000 if previous_boot is not None else 0
                    base=row['monoMs'];previous_boot=row.get('boot')
                row['atMs']=max(0,row['monoMs']-base+offset);last=row['atMs']
                yield row
        finally:database.close()


def shareable_frames(events):
    # Omit private/stale UI frames and a safety window around credential entry.
    private=[e['atMs'] for e in events if e.get('source')=='browser' and e.get('event')=='ui.state' and e.get('detail',{}).get('privateUi')]
    frames=[]
    for row in events:
        if row.get('source')=='screen' and row.get('event')=='frame':
            detail=row.get('detail',{}); name=detail.get('file','')
            if not detail.get('safe') or not re.fullmatch(r'frame-[0-9]{8}\.png',name): continue
            if any(abs(row['atMs']-p)<2500 for p in private): continue
            frames.append({'atMs':row['atMs'],'file':'frames/'+name})
    return frames


def replay_data(directory):
    events=list(replay_events(directory));meta=read(directory/'metadata.json',{})
    return {'schema':1,'metadata':{k:v for k,v in meta.items() if k!='offsets'},'events':events,'frames':shareable_frames(events)}


def export_recording(directory, destination, template):
    metadata={k:v for k,v in read(directory/'metadata.json',{}).items() if k!='offsets'}
    destination.mkdir(mode=0o750,parents=True,exist_ok=True)
    required=sum(p.stat().st_size for p in directory.rglob('*') if p.is_file())*2+64*1024*1024
    if shutil.disk_usage(destination).free<required:raise RuntimeError('Not enough space for a complete replay export; recording is preserved')
    with tempfile.TemporaryDirectory(dir=destination,prefix='.export-') as temporary:
        staging=Path(temporary); (staging/'frames').mkdir()
        screen_events=[]
        with (staging/'events.jsonl').open('w') as stream:
            for event in replay_events(directory,staging):
                stream.write(json.dumps(event)+'\n')
                if event.get('source')=='screen' or (event.get('source')=='browser' and event.get('event')=='ui.state'):
                    screen_events.append(event)
        frames=shareable_frames(screen_events)
        frames=[f for f in frames if (directory/'private/frames'/Path(f['file']).name).is_file()
                and not (directory/'private/frames'/Path(f['file']).name).is_symlink()]
        for frame in frames:
            source=directory/'private/frames'/Path(frame['file']).name
            if source.is_file() and not source.is_symlink(): shutil.copyfile(source,staging/frame['file'])
        before,after=template.split('__RECORDING_DATA__',1)
        escape=lambda text:text.replace('<','\\u003c').replace('>','\\u003e').replace('&','\\u0026')
        with (staging/'replay.html').open('w') as stream:
            stream.write(before+escape(json.dumps({'schema':1,'metadata':metadata,'frames':frames}))[:-1]+',"events":[')
            first=True
            with (staging/'events.jsonl').open() as rows:
                for row in rows:
                    if not first:stream.write(',')
                    stream.write(escape(row.strip()));first=False
            stream.write(']}'+after)
        (staging/'metadata.json').write_text(json.dumps(metadata,indent=2))
        (staging/'README.txt').write_text('Open replay.html locally. Screens are sampled once per second. Timeline includes technical events, not executable phone commands. Raw HCI and private/unknown UI frames stay on the Pi. Cross-boot gaps are compressed to one second; original timestamps remain in events.jsonl.\n')
        final=destination/(directory.name+'-'+str(time.time_ns())+'.tar.gz')
        with tarfile.open(final,'w:gz') as tar:
            for path in staging.rglob('*'): tar.add(path,arcname=str(path.relative_to(staging)),recursive=False)
        final.chmod(0o640)
    return final


def prune(directory, budget, protected=()):
    entries=[p for p in directory.iterdir() if p.name not in protected and not p.is_symlink() and not p.name.startswith('.')]
    entries.sort(key=lambda p:p.stat().st_mtime)
    def size(path):return sum(f.stat().st_size for f in path.rglob('*') if f.is_file()) if path.is_dir() else path.stat().st_size
    total=sum(size(p) for p in entries)
    while entries and total>budget:
        oldest=entries.pop(0);total-=size(oldest)
        if oldest.is_dir():shutil.rmtree(oldest)
        else:oldest.unlink()


def main():
    parser=argparse.ArgumentParser();parser.add_argument('action',choices=['start','stop','status','record','export'])
    args=parser.parse_args()
    if os.geteuid()!=0: raise SystemExit('Use sudo for the installed recorder')
    account=pwd.getpwnam(USER.read_text().strip())
    if args.action=='status': print(json.dumps(read(STATUS,{'running':False})));return
    if args.action=='start':
        subprocess.run(['systemctl','stop',SERVICE],check=False)
        ROOT.mkdir(mode=0o750,parents=True,exist_ok=True);os.chown(ROOT,0,account.pw_gid);ROOT.chmod(0o750)
        prune(ROOT,1024*1024*1024,protected=['exports'])
        config={'enabled':True,'id':time.strftime('%Y%m%dT%H%M%SZ',time.gmtime())+'-'+uuid.uuid4().hex[:8],
            'maxBytes':1024*1024*1024,'maxSeconds':3600,'screenSeconds':1,'packetBytes':256}
        atomic(CONFIG,config,0o644);subprocess.run(['systemctl','enable','--now',SERVICE],check=True)
        print(json.dumps(config));return
    if args.action=='stop':
        CONFIG.unlink(missing_ok=True);subprocess.run(['systemctl','stop',SERVICE],check=True);return
    config=read(CONFIG)
    if args.action=='record':
        if not config or not config.get('enabled'):return
        recorder=Recorder(config)
        for sig in [signal.SIGTERM,signal.SIGINT]:signal.signal(sig,lambda *_:recorder.stop.set())
        recorder.run();return
    if args.action=='export':
        session=config.get('id') if config else read(STATUS,{}).get('id')
        if not session or not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}',session):raise SystemExit('No recording available')
        template=Path('/usr/local/lib/round-carplay/recording-replay.html')
        if not template.exists():template=Path(__file__).with_name('recording-replay.html')
        exports=ROOT/'exports';exports.mkdir(mode=0o750,exist_ok=True)
        prune(exports,1024*1024*1024)
        result=export_recording(ROOT/session,exports,template.read_text())
        os.chown(result.parent,0,account.pw_gid);os.chown(result,0,account.pw_gid)
        print(result)


if __name__=='__main__':main()
