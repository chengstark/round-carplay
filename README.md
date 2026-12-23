# Round CarPlay v3

A round CarPlay dashboard using a Chromium browser, a local Node backend and
our current PlayPort host. The map fills the circular dashboard; native Phone
and Media panels, navigation details, clock, USB camera and system controls
share the round interface.

The current runtime lives on the `browser-kiosk` branch. Retained Electron
build tooling and older source modules are historical; the v3 Pi runtime is
the browser dashboard plus PlayPort. It uses the phone's Bluetooth/Wi-Fi
CarPlay connection directly.

## Raspberry Pi

Target: Raspberry Pi OS Trixie **64-bit**, initially a Pi 3 Model B. Install the
private bootstrap package using [the deployment guide](deploy/pi/README.md).
This runs the host, backend and kiosk as services at boot. Accessory identity,
phone pairing and private controller/network settings stay on the device and
are excluded from public update packages.

Physical Pi testing established a live phone session and visible dashboard.
Connection reliability, round-screen touch/geometry, audio, camera and the new
maintenance flows still need target validation.

## Wi-Fi and updates

Settings → Developer → **CarPlay mode** creates a private `clock-xxxxxx` Wi-Fi
network on the Pi. The saved iPhone pairs over Bluetooth and joins that network
for CarPlay, so driving does not depend on a home router. Choose **Internet
mode** to stop CarPlay and return to the remembered Wi-Fi for updates or SSH; use Settings →
Wi-Fi to select a different Internet network. Enable developer controls first.
The selected mode survives a reboot. Changing mode briefly disconnects CarPlay
and retains the phone's pairing and accessory identity. The first installation
needs the updated privileged network helper and `dnsmasq-base`; see the
[Pi deployment guide](deploy/pi/README.md).

**Restart Pi** is always available under Settings → System and also appears in
Developer settings. It asks for confirmation; no software update is required.

Settings → **Big map default mode** switches between the full map dashboard
(on, the default) and normal CarPlay (off). Normal CarPlay displays the complete
main stream, including its native controls, inside the round screen with the
existing CarPlay safe area. The background fills the circle. The choice is
saved, the Settings launcher remains available, and switching keeps the phone
connection and both video decoders running.

Spread two fingers apart on the CarPlay display to expand the streamed map to
fill the circle. Double tap the expanded map to return to normal CarPlay. There
is no visible button, and this temporary view does not change the saved default.
The gesture is enabled once the separate map feed has decoded a frame,
including while Phone or Music is visible; it does not guess the foreground
app. Pinching inward does not change display mode. These gestures do not zoom
the map itself. Single-finger touches still operate CarPlay; a brief
second-finger detection window
prevents an initial touch from becoming an accidental CarPlay tap. Settings,
clock and camera overlays disable the gesture. The touchscreen must report
at least two simultaneous contacts.

Settings → Wi-Fi provides a normal network chooser with saved passwords,
reconnect, and fallback to the previous profile if joining fails. PlayPort
refreshes its network/address settings after a switch.

Settings → System checks the dedicated signed v3 update feed. GitHub builds
our branch and the Pi downloads a ready-to-run ARM64 package. Automatic updates
wait while CarPlay is active. The previous release is retained and restored
when startup health checks fail. See [maintenance setup](deploy/pi/MAINTENANCE.md)
for the one-time bootstrap, signing secret and hosted release activation.

The dedicated GitHub workflow builds and publishes signed ARM64 releases. Its
first hosted build and public feed signature were verified. Device Wi-Fi
switching and the first OTA activation still require physical validation.

## Development

```sh
npm ci --ignore-scripts --legacy-peer-deps
./node_modules/.bin/tsc --noEmit -p tsconfig.backend.json
./node_modules/.bin/tsc --noEmit -p tsconfig.web.json --composite false
npm run test:pi
```

Build the standalone backend and web UI:

```sh
./node_modules/.bin/esbuild src/backend/index.ts --bundle --platform=node --format=cjs --target=node20 --external:bufferutil --external:utf-8-validate --outfile=out/pi/backend.cjs
./node_modules/.bin/vite build --config vite.renderer.config.ts
ROUND_CARPLAY_UI_DIR="$PWD/out/renderer" node out/pi/backend.cjs
```

The dashboard binds to `http://127.0.0.1:4000`. Configure `PLAYPORT_WS_URL` with
your local host endpoint/token to connect a phone; the backend keeps the token
out of the renderer. The current PlayPort CI source is captured in
[vendor](vendor/README.md); refresh that snapshot when the active host changes.

The full-circle map requests the middle quarter of the frame for the vehicle
marker. The phone controls the final map layout. The dashboard shows the
clock, turn guidance and trip details. During Google Maps guidance, it can
also [read the speed and posted limit locally](docs/speed-ocr.md) when
Google Maps draws them on the main CarPlay screen.

## Licence

MIT; see [LICENSE](LICENSE). PlayPort's source licence is preserved in its vendor
snapshot. Apple and CarPlay are trademarks of Apple Inc.; this project is not
affiliated with or endorsed by Apple.
