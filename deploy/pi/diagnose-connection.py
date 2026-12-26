#!/usr/bin/env python3
"""Report the first failing stage of the Round CarPlay connection path."""

from __future__ import annotations

import json
from http.client import HTTPException
from pathlib import Path
import re
import ssl
import subprocess
import sys
import urllib.request


CONFIG = Path.home() / ".config/round-carplay-deploy/settings.json"
NETWORK = Path("/etc/round-carplay/network.json")
IAP_ACCESSORY = "00000000-deca-fade-deca-deafdecacaff"
CARPLAY_DISCOVERY = "ec884348-cd41-40a2-9727-575d50bf1fd3"


def command(args: list[str], timeout: int = 10) -> str:
    try:
        return subprocess.run(
            args, capture_output=True, text=True, timeout=timeout, check=False
        ).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def flag(text: str, label: str) -> bool:
    return bool(re.search(rf"^\s*{re.escape(label)}:\s*yes\s*$", text, re.MULTILINE))


def connection_stage() -> str:
    # A single live snapshot follows the current bootstrap even if PlayPort
    # retries within one systemd invocation. Previous journal entries can
    # belong to another attempt or an earlier switch to CarPlay mode.
    try:
        with urllib.request.urlopen(
            'https://127.0.0.1:8080/api/status', timeout=3,
            context=ssl._create_unverified_context(),
        ) as response:
            report = json.load(response)
        if report.get('sessionActive') is True:
            return 'active'
        stage = report.get('wirelessStage')
        if report.get('sessionActive') is False and stage in ('starting', 'bluetooth', 'handshake', 'wifi'):
            return stage
    except (OSError, HTTPException, ValueError, AttributeError):
        pass
    return 'unknown'


def main() -> int:
    try:
        settings = json.loads(CONFIG.read_text())
        phone = str(settings["phone"]).upper()
        # The launcher's active hotspot profile overrides the saved home SSID.
        profile = json.loads(NETWORK.read_text()) if NETWORK.exists() else settings
        configured_ssid = profile["ssid"]
        configured_address = profile.get('address')
    except (OSError, ValueError, KeyError, TypeError):
        print("FAIL configuration: private Pi settings are missing or invalid")
        return 2

    controller = command(["bluetoothctl", "show"])
    phone_info = command(["bluetoothctl", "info", phone])
    # iwgetid may be empty for a hosted AP. An Ethernet IP alone cannot
    # confirm the Wi-Fi handoff either.
    radio = command(["iw", "dev", "wlan0", "info"])
    ssid = re.search(r"^\s*ssid (.+)$", radio, re.MULTILINE)
    active_ssid = ssid.group(1) if ssid else command(["iwgetid", "wlan0", "-r"]).strip()
    addresses = re.findall(r"\binet ([0-9.]+)/", command(["ip", "-o", "-4", "address", "show", "dev", "wlan0", "scope", "global"]))
    wifi_ready = bool(active_ssid and active_ssid == configured_ssid and addresses
                      and (not configured_address or configured_address in addresses))
    throttled = command(["vcgencmd", "get_throttled"]).strip()
    services = {
        name: command(["systemctl", "is-active", name]).strip()
        for name in (
            "round-carplay-playport.service",
            "round-carplay-backend.service",
            "round-carplay-browser-kiosk.service",
        )
    }
    stage = connection_stage() if services["round-carplay-playport.service"] == "active" else "unknown"
    active = stage == "active"
    rfcomm_open = stage in ("handshake", "wifi", "active")
    accepted = stage in ("wifi", "active")
    waiting = {
        "starting": "starting wireless receiver",
        "bluetooth": "waiting for iPhone iAP connection",
        "unknown": "current connection stage unavailable",
    }

    checks = [
        ("core services", services["round-carplay-playport.service"] == "active" and services["round-carplay-backend.service"] == "active", f"playport={services['round-carplay-playport.service'] or 'unknown'} backend={services['round-carplay-backend.service'] or 'unknown'}"),
        ("bluetooth", "Powered: yes" in controller, "controller powered" if "Powered: yes" in controller else "controller unavailable or off"),
        ("native bridge", (Path.home() / '.local/share/round-carplay-pi/current/playport/linux/bt-bridge/bt-bridge').is_file(), "PlayPort native Bluetooth bridge installed"),
        ("head-unit advertisement", IAP_ACCESSORY in controller and CARPLAY_DISCOVERY in controller, "iAP + CarPlay UUIDs advertised" if IAP_ACCESSORY in controller and CARPLAY_DISCOVERY in controller else "required local UUIDs missing"),
        ("phone bond", flag(phone_info, "Paired") and flag(phone_info, "Bonded") and flag(phone_info, "Trusted"), f"paired={flag(phone_info, 'Paired')} bonded={flag(phone_info, 'Bonded')} trusted={flag(phone_info, 'Trusted')}"),
        ("Wi-Fi", wifi_ready, "wlan0 matches PlayPort" if wifi_ready else "check wlan0 SSID and IPv4 address against PlayPort"),
        ("iAP transport", rfcomm_open, "RFCOMM opened" if rfcomm_open else waiting[stage]),
        ("Wi-Fi handoff", accepted, "iPhone accepted bootstrap" if accepted else "not completed"),
        ("CarPlay", active, "session active now" if active else "no active session reported by host"),
        ("display service", services["round-carplay-browser-kiosk.service"] == "active", f"kiosk={services['round-carplay-browser-kiosk.service'] or 'unknown'}"),
    ]
    first_failure = next((name for name, ok, _detail in checks if not ok), None)
    for name, ok, detail in checks:
        print(f"{'PASS' if ok else 'WAIT' if name in ('iAP transport', 'Wi-Fi handoff', 'CarPlay') else 'FAIL'} {name}: {detail}")
    if throttled:
        print(f"INFO power: {throttled}")
    print(f"RESULT {'ready' if first_failure is None else 'stopped at ' + first_failure}")
    return 0 if first_failure is None else 1


if __name__ == "__main__":
    sys.exit(main())
