import { EMPTY_SPEED, MAX_SAMPLE_AGE_MS, SPEED_CROP, StableSpeedReading, parseSpeedTiles, type SpeedOcrWord, type SpeedReading } from '../../../shared/speedOcr'
import { trace } from '../diagnostics'
import { findSpeedBox, type SpeedBox } from '../../../shared/speedBox'
import { readSpeedDigits } from '../../../shared/speedDigits'

/** Sample the decoded main stream before scaling or overlay composition. */
export class SpeedReader {
  private readonly crop = document.createElement('canvas')
  private readonly tiles = document.createElement('canvas')
  private readonly tile = document.createElement('canvas')
  private readonly stable = new StableSpeedReading()
  private pending: AbortController | null = null
  private nextRead = 0
  private expires?: number
  private timeout?: number
  private last: SpeedReading = EMPTY_SPEED

  // The old engine is opt-in for replay comparisons. Never fall back on an
  // uncertain match, which could silently undo a deliberate rejection.
  constructor(private readonly publish: (reading: SpeedReading) => void,
    private readonly tesseract = new URLSearchParams(location.search).get('speedReader') === 'tesseract') {}

  // Copy the crop synchronously. The decoder closes the frame as soon as this returns.
  frame(frame: VideoFrame): void {
    const sampledAt = performance.now()
    if (this.pending || sampledAt < this.nextRead) return
    this.nextRead = sampledAt + (this.tesseract ? 1000 : 250)
    try {
      const width = Math.round(frame.displayWidth * SPEED_CROP.width)
      const height = Math.round(frame.displayHeight * SPEED_CROP.height)
      if (this.crop.width !== width) this.crop.width = width
      if (this.crop.height !== height) this.crop.height = height
      const context = this.crop.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('Speed crop unavailable')
      context.drawImage(frame, Math.round(frame.displayWidth * SPEED_CROP.x), Math.round(frame.displayHeight * SPEED_CROP.y),
        width, height, 0, 0, width, height)
      const pixels = context.getImageData(0, 0, width, height)
      const box = findSpeedBox(pixels)
      if (!box) {
        trace('speed.ocr.noBox', {})
        this.reset()
        return
      }
      if (this.tesseract) this.compare(box, sampledAt)
      else this.accept(readSpeedDigits(pixels, box), sampledAt, !!box.limit)
    } catch {
      trace('speed.ocr.error', { engine: this.tesseract ? 'tesseract' : 'digits' })
      this.reset()
    }
  }

  private compare(box: SpeedBox, sampledAt: number): void {
    const request = new AbortController()
    this.pending = request
    this.timeout = window.setTimeout(() => this.reset(), MAX_SAMPLE_AGE_MS)
    void this.readTesseract(box, sampledAt, request).catch(() => {
      if (!request.signal.aborted) {
        trace('speed.ocr.error', {})
        this.reset()
      }
    }).finally(() => {
      if (this.pending === request) {
        window.clearTimeout(this.timeout)
        this.pending = null
      }
    })
  }

  private async readTesseract(box: SpeedBox, sampledAt: number, request: AbortController): Promise<void> {
    this.tiles.width = 480
    this.tiles.height = 120
    const sheet = this.tiles.getContext('2d')!
    sheet.fillStyle = '#fff'
    sheet.fillRect(0, 0, 480, 120)
    for (const [index, rect] of [box.limit, box.current, box.unit].entries()) {
      if (!rect) continue
      // Exclude the high-contrast seam next to the white limit sign.
      if (box.limit && index > 0) {
        rect.x += rect.width * .09
        rect.width *= .90
      }
      this.tile.width = Math.max(1, Math.ceil(rect.width * 3))
      this.tile.height = Math.max(1, Math.ceil(rect.height * 3))
      const tile = this.tile.getContext('2d', { willReadFrequently: true })!
      tile.drawImage(this.crop, rect.x, rect.y, rect.width, rect.height, 0, 0, this.tile.width, this.tile.height)
      const normalized = tile.getImageData(0, 0, this.tile.width, this.tile.height)
      for (let i = 0; i < normalized.data.length; i += 4) {
        let gray = Math.round(normalized.data[i] * .2126 + normalized.data[i + 1] * .7152 + normalized.data[i + 2] * .0722)
        if (index > 0) gray = 255 - gray
        gray = Math.max(0, Math.min(255, (gray - (index === 0 ? 105 : 140)) * 4))
        normalized.data[i] = normalized.data[i + 1] = normalized.data[i + 2] = gray
        normalized.data[i + 3] = 255
      }
      tile.putImageData(normalized, 0, 0)
      const scale = Math.min((index === 2 ? 88 : 120) / this.tile.width, 90 / this.tile.height)
      const w = this.tile.width * scale, h = this.tile.height * scale
      sheet.drawImage(this.tile, 0, 0, this.tile.width, this.tile.height, index * 160 + (160 - w) / 2, (120 - h) / 2, w, h)
    }
    const blob = await new Promise<Blob | null>(resolve => this.tiles.toBlob(resolve, 'image/png'))
    if (request.signal.aborted) return
    if (!blob) throw new Error('Speed crop encoding failed')
    const response = await fetch('/api/speed-ocr', {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob, signal: request.signal
    })
    if (!response.ok) throw new Error('Speed OCR unavailable')
    const { words }: { words: SpeedOcrWord[] } = await response.json()
    if (request.signal.aborted) return
    this.accept(parseSpeedTiles(words, box.limit !== null), sampledAt, !!box.limit)
  }

  private accept(parsed: SpeedReading, sampledAt: number, hasSign: boolean): void {
    const age = performance.now() - sampledAt
    if (age >= MAX_SAMPLE_AGE_MS) { this.reset(); return }
    const reading = this.stable.accept(parsed, sampledAt)
    trace('speed.ocr.result', {
      engine: this.tesseract ? 'tesseract' : 'digits',
      age, hasSign, hasUnit: Boolean(parsed.unit),
      currentRead: parsed.current != null, currentShown: reading.current != null,
      limitRead: parsed.limit != null, limitShown: reading.limit != null
    })
    window.clearTimeout(this.expires)
    this.expires = window.setTimeout(() => this.update(EMPTY_SPEED), MAX_SAMPLE_AGE_MS - age)
    this.update(reading)
  }

  reset(): void {
    window.clearTimeout(this.expires)
    window.clearTimeout(this.timeout)
    this.pending?.abort()
    this.pending = null
    this.stable.reset()
    this.update(EMPTY_SPEED)
  }

  private update(reading: SpeedReading): void {
    if (reading.limit === this.last.limit && reading.current === this.last.current &&
        reading.unit === this.last.unit) return
    this.last = reading
    this.publish(reading)
  }
}
