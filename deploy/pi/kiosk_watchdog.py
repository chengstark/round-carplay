"""Run Chromium inside Cage and recover an unresponsive dashboard renderer."""
import http.client
import json
import math
import os
import subprocess
import sys
import time
import urllib.request


POLL_SECONDS = 4
STARTUP_GRACE = 45
STALL_SECONDS = 20
PROBE_ERRORS = (OSError, http.client.HTTPException, ValueError)


def page_age_ms():
    with urllib.request.urlopen('http://127.0.0.1:4000/api/kiosk-heartbeat', timeout=2) as response:
        data = json.loads(response.read(1024))
    if not isinstance(data, dict) or 'ageMs' not in data:
        raise ValueError('Missing kiosk heartbeat')
    age = data['ageMs']
    if age is not None and (type(age) not in (int, float) or not 0 <= age < math.inf):
        raise ValueError('Invalid kiosk heartbeat')
    return age


def run(command):
    try:
        page_age_ms()
    except PROBE_ERRORS:
        # During rollback or backend startup, keep Chromium's normal recovery
        # behavior if this installation cannot report page heartbeats.
        print('Kiosk heartbeat unavailable, using normal browser recovery', flush=True)
        return os.execv(command[0], command)

    browser = subprocess.Popen([*command, '--disable-hang-monitor', '--noerrdialogs'])
    grace = time.monotonic() + STARTUP_GRACE
    seen = False
    while True:
        try:
            return browser.wait(timeout=POLL_SECONDS)
        except subprocess.TimeoutExpired:
            pass
        try:
            age = page_age_ms()
        except PROBE_ERRORS:
            # Restarting Chromium cannot fix an unavailable backend. Give
            # the page a fresh window to report once the backend returns.
            grace = max(grace, time.monotonic() + STALL_SECONDS)
            continue
        now = time.monotonic()
        if age is None and seen:  # backend restarted and lost its last pulse
            grace = max(grace, now + STALL_SECONDS)
        seen = age is not None
        if now < grace or (seen and age < STALL_SECONDS * 1000):
            continue
        # Never signal a saved PID or another Chromium session. Cage exits
        # when this client exits; the kiosk unit already has Restart=always.
        print('Dashboard heartbeat stalled, restarting kiosk', flush=True)
        browser.terminate()
        try:
            return browser.wait(timeout=3)
        except subprocess.TimeoutExpired:
            browser.kill()
            return browser.wait()


if __name__ == '__main__':
    sys.exit(run(sys.argv[1:]))
