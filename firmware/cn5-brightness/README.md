# XIAO CN5 brightness controller — v5.1.4

Target: Seeed Studio XIAO ESP32C3, with the existing direct open-drain CN5 wiring.
D4/GPIO6 controls LEFT (brighten), D5/GPIO7 controls RIGHT (dim). LOW presses;
open-drain HIGH releases. This firmware is for the installed direct GPIO board.

## Network behavior

The firmware preserves the original v5 home-network NVS record and 256-bit
control/OTA token. A separate NVS record holds one preferred Pi hotspot.

- Prefer the explicitly enrolled Pi hotspot whenever it is visible, including
  when home Wi-Fi is also available in the garage.
- Automatically return to home Wi-Fi when the Pi switches to Internet mode or
  leaves range. Retry a failed preferred connection with a cooldown so bad
  credentials cannot permanently prevent home-network access.
- Probe the managed Pi hotspot on channel 6 while on home Wi-Fi; scan all
  channels when disconnected. This matches the current Pi AP profile.
- Scan asynchronously. Suppress scan/roam while armed, holding a button, or
  updating firmware. Every network transition releases and disarms both outputs.
- Join only exact saved SSIDs with their saved passwords. A matching `clock-`
  prefix alone never grants access or transfers credentials.

`firmware: v5` and `mode: DIRECT_OPEN_DRAIN` remain compatible with the Pi app.
`build: v5.1.4-dual-wifi`, `network_schema: 2`, `network_role: home|preferred` and
`preferred_configured` identify the new capabilities. Join-attempt/timeout counts
and the last Wi-Fi disconnect reason are available in authenticated status. SSIDs in status are hex
encoded to preserve arbitrary UTF-8 bytes without returning passwords.

## Build and verify

Run from this directory; PlatformIO uses the pinned platform in platformio.ini:

```sh
c++ -std=c++11 -Isrc tests/wifi_selection_test.cpp -o /tmp/cn5-wifi-test
/tmp/cn5-wifi-test
pio run
```

The OTA image is `.pio/build/seeed_xiao_esp32c3/firmware.bin`. Build outputs and
private profiles stay out of Git. Initial USB installation uses the confirmed
XIAO ESP32C3 port with `pio run --target upload --upload-port YOUR_PORT`.
Use the existing board's confirmed electrical setup and disconnected CN5 for
initial USB flashing/bench work.

## Update an existing v5 controller wirelessly

Keep the Pi and XIAO on the existing home Wi-Fi. Use an owner-only private
host/token profile, such as the Pi's
`~/.local/share/round-carplay-pi/private/brightness.json` or its exported copy.
On a machine with PlatformIO installed:

```sh
python3 tools/ota.py --profile /private/path/brightness.json \
  --image .pio/build/seeed_xiao_esp32c3/firmware.bin
```

The uploader can also run on the Pi with `--espota /path/to/espota.py` pointing
at the SDK's `framework-arduinoespressif32/tools/espota.py`, and a copied image.
It authenticates the existing v5 controller, sends OFF, verifies released
outputs, uploads once, and checks the rebooted build and release state.
Credentials remain in process memory and never appear in command arguments or
terminal output. An uncertain upload is not automatically repeated.

## Enroll this Pi hotspot

Install the current Pi brightness helper and retain the existing private
brightness profile. With the Pi in Internet mode:

```sh
sudo python3 /usr/local/lib/round-carplay/brightness.py enroll-carplay
python3 /usr/local/lib/round-carplay/brightness.py status
```

The helper reads this Pi's hotspot password locally and sends it to the XIAO's
authenticated `POST /wifi/preferred` endpoint. Home credentials and the control
token stay intact. On a replacement Pi, import the private brightness profile
and run the same enrollment command while both devices are on home Wi-Fi.
The XIAO needs the v5.1.4 update only once. No phone pairing change is involved.

Enrollment and status do not arm or press a brightness button. Check the
app's brightness status in CarPlay mode, then Internet mode, before an observed
physical button test.

## Protocol and output behavior

- `GET /status`: authenticated software state, firmware and network role.
- `POST /wifi/preferred`: exactly two form fields, `ssid` and `password`.
  Requires the existing Bearer token; saves the preferred profile in NVS and
  disarms outputs. The primary home record is preserved.
- `POST /command`: existing ARM, OFF, LEFT/RIGHT, diagnostic pulse and
  LEFT_START/RIGHT_START commands remain unchanged.
- USB HELP/STATUS/OFF and the original USB-only PROVISION command remain
  compatible with v5. USB PROVISION sets the primary network and token.
- ArduinoOTA uses the existing token on port 3232 and disarms before writing.
- GUI holds are capped at 12 seconds; arming expires after 30 seconds. Startup,
  transport loss, malformed commands and OTA release/disarm outputs.

HTTP uses the trusted local LAN without transport encryption. NVS is not
encrypted by this firmware. Do not forward the controller ports to the Internet
or commit passwords, profiles or raw private captures. Status describes commanded
software state, not measured CN5 voltages or verified physical display response.
