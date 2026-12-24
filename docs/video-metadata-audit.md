# Inspecting supplemental CarPlay video metadata on the CM4

This temporary diagnostic subscribes through the localhost PlayPort bridge.
It examines the compressed video before Chromium decodes it. It never sends
phone controls or stores raw frames, app text, binary payloads or user data.
Like another viewer, it can cause PlayPort to request an initial keyframe.
The kiosk and the Bluetooth pairing remain unchanged.

Run `node --test scripts/test-inspect-playport-video.cjs` before use.
Copy `scripts/inspect-playport-video.cjs` into a new private directory under
the Pi user's runtime directory, with the system Node.js `ws` package available.
Start in Internet mode, in that directory on the Pi.

```sh
umask 077
systemd-run --user --unit=playport-video-audit --collect \
  --property=RuntimeMaxSec=2800 --property=Nice=12 \
  --property=WorkingDirectory="$PWD" /usr/bin/node "$PWD/inspect-playport-video.cjs"
cat counts.json
```

Wait for the armed state. While parked, select CarPlay mode and start
Google Maps navigation. Leave the map visible for at least 45 seconds,
then return to Internet mode. The probe exits on return, after 12 minutes
of sampling or 45 minutes total, whichever comes first. Reconnect over
SSH and read counts.json in the same directory before rebooting.
To stop early, run `systemctl --user stop playport-video-audit`.

## Interpreting the summary

- Sample keys encode stream, codec and route state. Stream 110 is the main
  display and 111 is the cluster map. Codec 1 is AVC and 2 is HEVC.
  Google means the receiver reported an active Google Maps route. The
  navigation metadata alone cannot prove which app was in the foreground.
- Inspect the frame and keyframe counts, noCodec, malformed, unframed and
  errors before concluding that a sample contains no supplemental data.
- In AVC, NAL type 6 carries supplemental information. In HEVC, types 39
  and 40 do. The sei object counts the messages by payload type and reports
  minimum and maximum byte lengths. Types 4 and 5 are user data. Fixed word
  matches are clues only. Binary fields could contain no readable words.
- A sample with no SEI messages rules out that path only for those frames.
  This test does not inspect the original transport headers, other private
  protocols or the iPhone's memory. A parked test cannot rule out metadata
  emitted only in motion.
