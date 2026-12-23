# Local CarPlay speed OCR

While parked, enable Show speedometer in [Google Maps on iOS](https://support.google.com/maps/answer/9356324?co=GENIE.Platform%3DiOS&hl=en)
if available. Open Google Maps in normal CarPlay, start driving directions,
then spread two fingers to expand the map. Double-tap to return to normal
CarPlay. The extra card appears only on the full-circle map during active
Google Maps guidance. It is supplemental and may lag or misread digits.
Use the vehicle speedometer and posted road signs.

The browser reads a small upper-right crop of the **main** Google Maps CarPlay
stream, while the separate map stream remains the round background. It locates
the sign/readout using neutral light/dark connected regions, removes the sign
border, and builds separate grayscale tiles for the limit, speed and unit.
Tesseract reads a 480 × 120 image as sparse text at most once per second,
using one CPU thread. Only one request
per viewer is in flight. No images are saved or sent outside localhost.

On Raspberry Pi OS install the native engine and English data:

```sh
sudo apt-get install --no-install-recommends tesseract-ocr tesseract-ocr-eng
```

The backend uses `/usr/bin/tesseract` on Linux and
`/opt/homebrew/bin/tesseract` for local Mac tests. `ROUND_CARPLAY_OCR_BIN` can
override the executable path. No Swift, Python, ImageMagick or browser WASM is
required at runtime.

Words need 80% confidence. The reader checks units, position and numeric
ranges. Two consecutive samples must agree on the limit. Current speed
needs two plausible readings in the same unit and can change between samples.
The card shows the latest confirmed number independently for each field.
Missing or ambiguous digits clear that field. Dashes never count as zero.
Readings expire 2.5 seconds after capture even if frames stop arriving.
The card hides when neither value is available. The reader never extrapolates.
`/health` reports engine availability, completed reads and last OCR duration.

This initial detector targets Google Maps' light rectangular speed-limit sign
and adjacent dark speed readout, with the currently negotiated round-safe main
screen. Other sign styles/layouts need validation. Music/Phone replace Maps on
the shared main stream, so the OCR values disappear until Maps is visible in
that stream again. The reader does not switch apps or change routes.

Run parser and detector checks with `node --test scripts/test-speed-ocr.cjs`.
The CM4 replay covers parked frames and synthetic changing digits. Real
moving-speed accuracy still needs validation. With detailed logging on,
`speed.ocr.result` records detection flags and latency without the digits.
