"""Upload one confirmed XIAO image using an existing private profile; no armed presses."""
import argparse
import contextlib
import hashlib
import http.client
import importlib.util
import io
import json
import logging
from pathlib import Path
import socket
import sys
import time
from urllib.parse import urlencode

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--profile',type=Path,required=True)
parser.add_argument('--image',type=Path,required=True)
parser.add_argument('--espota',type=Path,default=Path.home()/'.platformio/packages/framework-arduinoespressif32/tools/espota.py')
parser.add_argument('--expected-build',default='v5.1.4-dual-wifi')
parser.add_argument('--http-timeout',type=float,default=12)
args=parser.parse_args()
if not 0 < args.http_timeout <= 30:parser.error('--http-timeout must be between 0 and 30 seconds')
profile=json.loads(args.profile.read_text())
if not isinstance(profile.get('token'),str) or len(profile['token'])!=64 or any(c not in '0123456789abcdef' for c in profile['token']):
    raise SystemExit('Invalid private controller profile')
import ipaddress
host=socket.gethostbyname(profile['host'])
if not ipaddress.ip_address(host).is_private or ipaddress.ip_address(host).is_loopback:
    raise SystemExit('Expected a private LAN controller address')
def request(method='GET',path='/status',command=None):
    h=http.client.HTTPConnection(host,80,timeout=args.http_timeout)
    try:
        headers={'Authorization':'Bearer '+profile['token']}
        body=None
        if command:
            body=urlencode({'command':command});headers['Content-Type']='application/x-www-form-urlencoded'
        h.request(method,path,body=body,headers=headers)
        r=h.getresponse();d=json.loads(r.read(16384))
        if r.status!=200:raise RuntimeError('Controller rejected request')
        return d
    finally:h.close()
def released(d):
    return d.get('firmware')=='v5' and d.get('mode')=='DIRECT_OPEN_DRAIN' and not d.get('armed') and d.get('left')==d.get('right')=='RELEASED'
before=request()
if before.get('firmware')!='v5' or before.get('mode')!='DIRECT_OPEN_DRAIN':raise SystemExit('Wrong controller; no upload')
before=request('POST','/command','OFF')
if not released(before):raise SystemExit('Release state not confirmed; no upload')
image=args.image;data=image.read_bytes()
if not data or data[0]!=0xe9 or len(data)>0x140000:raise SystemExit('Invalid image size; no upload')
print(json.dumps({'phase':'uploading','host':host,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),'outputs':'RELEASED'}),flush=True)
spec=importlib.util.spec_from_file_location('espota',args.espota);espota=importlib.util.module_from_spec(spec);spec.loader.exec_module(espota)
espota.TIMEOUT=3
s=socket.socket();s.bind(('',0));port=s.getsockname()[1];s.close()
logging.disable(logging.CRITICAL)
with contextlib.redirect_stdout(io.StringIO()),contextlib.redirect_stderr(io.StringIO()):
    result=espota.serve(host,'0.0.0.0',3232,port,profile['token'],str(image))
logging.disable(logging.NOTSET)
if result:raise SystemExit('OTA did not confirm success; no automatic retry')
print(json.dumps({'phase':'uploaded','automaticRetry':False}),flush=True)
deadline=time.monotonic()+60
while time.monotonic()<deadline:
    time.sleep(1)
    try:after=request()
    except Exception:continue
    if released(after) and after.get('build')==args.expected_build and after.get('network_schema')==2:
        print(json.dumps({'phase':'verified','build':after['build'],'outputs':'RELEASED','armed':False,'ip':after.get('ip')}),flush=True)
        sys.exit(0)
raise SystemExit('Upload accepted, rebooted new firmware not yet verified; no automatic retry')
