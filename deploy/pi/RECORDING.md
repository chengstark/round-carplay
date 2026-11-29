# Replayable connection diagnostics

Install the current Pi package (including `grim` and BlueZ's `btmon`). Start a
recording over SSH while Internet mode is active:

```sh
sudo /usr/local/sbin/round-carplay-recording start
sudo /usr/local/sbin/round-carplay-recording status
```

The independent root-owned service remains running when the kiosk, backend or
CarPlay host restarts. Its enabled session resumes at boot. Switching to the Pi
hotspot does not require a Mac/SSH connection for collection. Developer settings
shows the live event and screen-frame counts.

A recording collects:

- NetworkManager, BlueZ, kernel, kiosk, backend, power and maintenance journals.
- A private Bluetooth HCI/btsnoop recording, including connection failure status.
- BlueZ D-Bus messages and live NetworkManager state changes.
- A private non-promiscuous Wi-Fi packet capture (256-byte packet headers by
  default), covering DHCP, discovery and connection establishment.
- Network command start/end/error timings, role transitions and rollback.
- Wi-Fi channel/stations, addresses/routes, saved-phone bond/trust/connection,
  service PIDs/restarts, host session status, process memory/CPU and throttling.
- Correlated browser/backend RPC requests, replies, timeouts and socket reconnects.
- PlayPort control messages and binary message headers/lengths; per-frame codec,
  decoder generation/queue, submitted/dropped/drawn frame timings and recovery.
- User control actions, viewport/display mode, local clock visibility, page errors,
  canvas context loss and one actual compositor screenshot per second.

The host enables detailed JVM/iAP debug logs only while recording is enabled.
Technical event logging omits RPC argument contents and raw audio/video payloads.
It does not change the Bluetooth pairing or CarPlay protocol.

Recordings stop at one hour, 1 GiB of session data, or low free disk space.
Application event caches are bounded to 128 MiB. Starting a new session prunes
old closed recordings to a 1 GiB retention budget; exports have a separate
1 GiB retention budget. The active evidence is preserved when an export cannot
fit on disk. Normal operation has recording disabled unless explicitly started.

After reproducing the issue and returning to Internet mode:

```sh
# Export a snapshot while recording continues, or stop it first.
sudo /usr/local/sbin/round-carplay-recording export
sudo /usr/local/sbin/round-carplay-recording stop
```

The export command prints an archive path under
`/var/log/round-carplay-recordings/exports/`. It is readable by the kiosk account
and can be copied privately with SCP. Extract it and open **replay.html** on the
Mac. It works offline, with playback/seek, speed selection, frame stepping,
event filtering and complete selected-event details. JSONL and metadata are
included for programmatic analysis.

The visual replay uses sampled screenshots rather than a full-frame-rate video.
It replays evidence, not executable phone commands. Current-boot service logs may
precede the first screen frame. Boot gaps are compressed to one second in the
viewer; original wall and monotonic timestamps and boot IDs remain in each event.
Late events and retried browser uploads are ordered/deduplicated during export
using a disk-backed index.

Passwords, access tokens and pairing keys are redacted from the shareable timeline.
Raw HCI/packet captures and private/stale/unknown UI screenshots remain in root-only
storage on the Pi. Frames near credential-entry UI are omitted from exports.
Screen frames can still contain the phone content explicitly being recorded;
keep archives private. No recordings or device identity files belong in Git.

Existing devices need the installed recorder/service/template refreshed once,
because ordinary dashboard OTA preserves root-owned maintenance helpers. The
installer provisions these files for a new Pi without enabling recording.
