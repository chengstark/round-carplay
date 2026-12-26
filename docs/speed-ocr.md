# Reading Google Maps digits from decoded CarPlay frames

While parked, enable Show speedometer in [Google Maps on iOS](https://support.google.com/maps/answer/9356324?co=GENIE.Platform%3DiOS&hl=en)
if available. Open Google Maps in normal CarPlay, start driving directions,
then spread two fingers to expand the map. Double-tap to return to normal
CarPlay. The extra card appears only on the full-circle map during active
Google Maps guidance. It is supplemental and may lag or misread digits.
Use the vehicle speedometer and posted road signs.

The browser samples the upper-right corner of the **main** decoded CarPlay
VideoFrame (stream 110). The separate map stream remains the round background.
The default reader samples immediately, then at most once every 250 ms.
If frames arrive in a burst, it retains only the newest skipped frame in
memory until the next sample. This lets it check the final frame even if
the stream goes quiet. Each frame is sampled at most once. Confirmation
and expiry use the original frame arrival time. Resetting the reader releases
the retained frame. The reader processes pixels locally on a small canvas
without encoding a PNG, saving images or calling the backend.

The detector checks candidate light signs with adjacent dark panels and
standalone dark readouts. A larger map label no longer takes priority over
a verified panel. Conflicting readable panels are rejected. The matcher
normalizes the strokes and compares the unit
as a whole word and the numbers as individual digits against fixed templates.
It requires a clear winner over the next distinct candidate. A side-clipped digit,
unrecognized fragment or uncertain split invalidates the entire number.
An unreadable unit hides both numbers. A unit cannot be inferred from the
dashboard preferences.

Two consecutive samples must agree on the limit. Current speed
needs two plausible readings in the same unit and can change between samples.
The card shows the latest confirmed number independently for each field.
Missing or ambiguous digits clear that field. Dashes never count as zero.
Readings expire 2.5 seconds after capture even if frames stop arriving.
The main stream can stop updating while the separate map continues.
Stopping the main stream clears both readings and allows immediate sampling
on restart. A map-only stream event no longer resets the main reader.
The card hides when neither value is available. The reader never extrapolates.

The detector targets Google Maps' light rectangular speed-limit sign
and adjacent dark speed readout, with the currently negotiated round-safe main
screen. Other sign styles/layouts need validation. Music/Phone replace Maps on
the shared main stream, so the values disappear until Maps is visible in
that stream again. The reader does not switch apps or change routes.

Run `node --test scripts/test-speed-ocr.cjs`.
When detailed logging is enabled, `speed.ocr.state` records view eligibility,
session availability and the navigation provider category.
`speed.ocr.noBox` means no panel geometry
matched. `speed.ocr.rejected` distinguishes an unreadable unit, missing
digits and ambiguous panels. `speed.ocr.result` records the candidate index,
engine, detection flags and latency. `speed.ocr.expired` marks a timeout.
These events omit the digits. The CM4 replay used crops of four parked kiosk captures (35 mph limit
and dashes), two surrounding frames and synthetic changing digits. It
exercised WebCodecs VideoFrame input in an isolated Chromium session.
Real moving-speed accuracy and the live main-stream layout still need validation.

## Comparing against Tesseract

For replay comparisons only, append `?speedReader=tesseract` to the kiosk
URL (or `&speedReader=tesseract` after existing parameters). This explicitly
switches to the old 480 × 120 PNG reader at up to one request per second.
Uncertain template matches never trigger this mode automatically.
Tesseract words require at least 80% confidence. The backend's `/health`
reports availability, completed reads and duration for Tesseract only.

To install the comparison engine and English data on Raspberry Pi OS, run

```sh
sudo apt-get install --no-install-recommends tesseract-ocr tesseract-ocr-eng
```

The backend uses `/usr/bin/tesseract` on Linux and
`/opt/homebrew/bin/tesseract` for local Mac tests. `ROUND_CARPLAY_OCR_BIN` can
override the executable path. No Swift, Python, ImageMagick or browser WASM is
required at runtime.
