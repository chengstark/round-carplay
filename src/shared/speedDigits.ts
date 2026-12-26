import type { PixelImage, PixelRect, SpeedBox } from './speedBox'
import type { SpeedReading, SpeedUnit } from './speedOcr'

// Tiny sans-serif reference masks. Match the unit as one word because individual
// letters can be as little as one pixel apart on the 512 px main stream.
const digits = [
  ['0', '..###../.#####./##...##/##...##/##...##/##...##/##...##/##...##/##...##/.#####./..###..'],
  ['1', '...##/.####/#####/...##/...##/...##/...##/...##/...##/...##/...##'],
  ['1', '...##../.####../#####../...##../...##../...##../...##../...##../...##../#######/#######'],
  ['2', '..###../.#####./##...##/.....##/....##./...##../..##.../.##..../##...../#######/#######'],
  ['2', '..####../.######./###..###/##...###/.....##./....###./...###../..###.../.###..../###...../########/########'],
  ['3', '.####../######./##...##/.....##/....##./..####./....###/.....##/##...##/######./.####..'],
  ['4', '....##./...###./...###./..####./.##.##./.##.##./##..##./#######/#######/....##./....##.'],
  ['5', '.######/.######/.##..../##...../######./###.###/.....##/.....##/##...##/######./.####..'],
  ['6', '...###./..####./.##..../##...../######./###.###/##...##/##...##/##...##/.#####./..###..'],
  ['7', '#######/#######/.....##/....##./....##./...##../...##../..##.../..##.../.##..../.##....'],
  ['8', '..###../.#####./##...##/##...##/.#####./..###../.#####./##...##/##...##/.#####./..###..'],
  ['8', '..####../.######./###..###/###..###/.##..##./.######./.######./###..###/###..###/###..###/.######./..####..'],
  ['9', '..###../.#####./##...##/##...##/##...##/###.###/.######/.....##/....##./.####../.###...']
].map(reference)

const units = [
  ['mph', '...............##.../...............##.../####.##..####..####./########.#####.#####/##.##.##.##.##.##.##/##.##.##.##.##.##.##/##.##.##.#####.##.##/##.##.##.####..##.##/.........##........./.........##.........'],
  ['km/h', '##.........##.../##.........##.../##.##.####.####./####..##########/###...##.####.##/####..##.####.##/#####.#######.##/##.##.####.##.##/......##......../......##........'],
  ['km/h', '##.............##.../##.............##.../##.##.####.##..####./####..########.#####/###...##.##.##.##.##/####..##.##.##.##.##/#####.##.##.##.##.##/##.##.##.##.##.##.##'],
  ['km/h', '##...............#.##.../##..............##.##.../##.##.####.##...##.####./####..########..#..#####/###...##.##.##.##..##.##/####..##.##.##.##..##.##/#####.##.##.##.#...##.##/##.##.##.##.####...##.##/..............#.........']
].map(reference)

type Mask = { width: number; height: number; pixels: Float32Array }
type Reference = { label: string; samples: Float32Array }

function reference([label, pattern]: string[]): Reference {
  const rows = pattern.split('/')
  return { label, samples: normalize({
    width: rows[0].length, height: rows.length,
    pixels: Float32Array.from(rows.join('').split(''), c => c === '#' ? 1 : 0)
  }, label.length > 1) }
}

// Bilinear sampling followed by zero-mean normalization makes stroke pattern
// comparable across resolutions, contrast changes and slightly different weights.
function normalize(mask: Mask, word: boolean): Float32Array {
  const { width, height, pixels } = mask
  const cols = word ? 24 : 10, rows = 14
  const out = new Float32Array(rows * cols)
  let sum = 0, energy = 0
  for (let j = 0; j < rows; j++) {
    const y = Math.max(0, (j + .5) * height / rows - .5)
    const top = Math.floor(y), bottom = Math.min(top + 1, height - 1), dy = y - top
    for (let i = 0; i < cols; i++) {
      const x = Math.max(0, (i + .5) * width / cols - .5)
      const left = Math.floor(x), right = Math.min(left + 1, width - 1), dx = x - left
      const a = pixels[top * width + left] * (1 - dx) + pixels[top * width + right] * dx
      const b = pixels[bottom * width + left] * (1 - dx) + pixels[bottom * width + right] * dx
      const v = a * (1 - dy) + b * dy
      out[j * cols + i] = v
      sum += v
      energy += v * v
    }
  }
  const norm = Math.sqrt(Math.max(1e-6, energy - sum * sum / out.length))
  for (let i = 0; i < out.length; i++) out[i] = (out[i] - sum / out.length) / norm
  return out
}

function classify(mask: Mask, word: boolean): string | null {
  const samples = normalize(mask, word)
  const scores = new Map<string, number>()
  for (const ref of word ? units : digits) {
    let score = 0
    for (let i = 0; i < samples.length; i++) score += samples[i] * ref.samples[i]
    scores.set(ref.label, Math.max(score, scores.get(ref.label) ?? -1))
  }
  const [[best, score], [, second]] = [...scores].sort((a, b) => b[1] - a[1])
  if (score < (word ? .62 : .61) || score - second < (word ? .1 : .07)) return null
  return best
}

function tile(image: PixelImage, rect: PixelRect, darkInk: boolean, trim: boolean): Mask | null {
  const left = Math.round(rect.x + (trim ? rect.width * .09 : 0))
  const top = Math.round(rect.y), right = Math.round(rect.x + rect.width)
  const bottom = Math.round(rect.y + rect.height)
  if (left < 0 || top < 0 || right > image.width || bottom > image.height) return null
  const width = right - left, height = bottom - top
  const pixels = new Float32Array(width * height)
  let lo = 255, hi = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = ((y + top) * image.width + x + left) * 4
      const r = image.data[i], g = image.data[i+1], b = image.data[i+2]
      const v = darkInk ? 255 - (r + 2 * g + b) / 4 : Math.max(r, g, b)
      lo = Math.min(lo, v)
      hi = Math.max(hi, v)
      pixels[y * width + x] = v
    }
  }
  if (lo > 85 || hi - lo < 85) return null
  for (let i = 0; i < pixels.length; i++) pixels[i] = (pixels[i] - lo) / (hi - lo)
  return { width, height, pixels }
}

function bounds(mask: Mask, start: number, end: number): PixelRect | null {
  const { width, height, pixels } = mask
  let left = end, right = -1, top = height, bottom = -1
  for (let y = 0; y < height; y++) {
    for (let x = start; x < end; x++) {
      if (pixels[y * width + x] < .48) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
  }
  return right < left ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
}

function crop(mask: Mask, rect: PixelRect): Mask {
  const { x, y, width, height } = rect
  const pixels = new Float32Array(width * height)
  for (let i = 0; i < height; i++) {
    const offset = mask.width * (y + i) + x
    pixels.set(mask.pixels.subarray(offset, offset + width), i * width)
  }
  return { width, height, pixels }
}

function readUnit(image: PixelImage, box: SpeedBox): SpeedUnit | null {
  // Allow for rounding at the bottom of the panel. Cutting off the descender
  // of "mph" can turn it into a confident but wrong metric match.
  const rect = { ...box.unit, height: box.unit.height + 1 }
  const mask = tile(image, rect, false, !!box.limit)
  if (!mask) return null
  const r = bounds(mask, 0, mask.width)
  if (!r || r.height < 5 || r.width < 10 || r.width / r.height < 1.3 || r.width / r.height > 3.3) return null
  if (r.y + r.height === mask.height) {
    const y = Math.round(rect.y + rect.height)
    if (y >= image.height) return null
    const left = Math.round(rect.x + (box.limit ? rect.width * .09 : 0))
    for (let x = r.x; x < r.x + r.width; x++) {
      if (mask.pixels[(mask.height - 1) * mask.width + x] < .48) continue
      const i = (y * image.width + left + x) * 4
      if (Math.min(image.data[i], image.data[i + 1], image.data[i + 2]) >= 135) return null
    }
  }
  return classify(crop(mask, r), true) as SpeedUnit | null
}

// Antialiasing may leave no empty column between two digits. Only split a
// double-width run where two full-height glyphs meet at a low-ink seam.
function splitPair(mask: Mask, r: PixelRect): PixelRect[] {
  const end = r.x + r.width
  let best = .15, cut = -1
  for (let x = r.x + Math.ceil(r.width * .4); x <= r.x + r.width * .6; x++) {
    let ink = 0
    for (let y = r.y; y < r.y + r.height; y++) {
      const i = y * mask.width + x
      ink += Math.min(mask.pixels[i - 1], mask.pixels[i])
    }
    if (ink / r.height < best) { best = ink / r.height; cut = x }
  }
  if (cut === -1) return []
  const left = bounds(mask, r.x, cut), right = bounds(mask, cut, end)
  return left && right ? [left, right] : []
}

function readNumber(mask: Mask | null, min: number, max: number): number | null {
  if (!mask) return null
  // An extra fragment, dash or clipped digit invalidates the whole field.
  const rects: PixelRect[] = []
  let start = -1
  for (let x = 0; x <= mask.width; x++) {
    if (x < mask.width && bounds(mask, x, x + 1)) {
      if (start < 0) start = x
    } else if (start >= 0) {
      const r = bounds(mask, start, x)!
      // The top or baseline can align with the tile. Reject side clipping,
      // which could lose a leading or trailing digit.
      if (start === 0 || x === mask.width || r.width > r.height * 1.8) return null
      if (r.width > r.height) {
        const pair = splitPair(mask, r)
        if (!pair.length) return null
        rects.push(...pair)
      } else rects.push(r)
      if (rects.length > 3) return null
      start = -1
    }
  }
  let text = ''
  for (const r of rects) {
    if (r.height < Math.max(7, mask.height * .38) || r.width < 2 || r.width > r.height * .95 ||
        Math.abs(r.height - rects[0].height) > r.height * .2 ||
        Math.abs(r.y - rects[0].y) > r.height * .2) return null
    const glyph = crop(mask, r)
    const digit = classify(glyph, false)
    // A horizontally softened zero can resemble an eight around the edges.
    // An eight must still have a stroke across its center.
    if (digit === '8') {
      const mid = Math.floor(r.height / 2) * r.width + Math.floor(r.width / 2)
      if (Math.max(glyph.pixels[mid - r.width], glyph.pixels[mid], glyph.pixels[mid + r.width]) < .48) return null
    }
    if (!digit || (digit === '0' && r.width > .81 * r.height) ||
        (digit === '1' && r.width > .73 * r.height) ||
        (digit !== '1' && r.width < .36 * r.height)) return null
    text += digit
  }
  if (!text || (text.length > 1 && text.startsWith('0'))) return null
  const value = Number(text)
  return value >= min && value <= max ? value : null
}

export function readSpeedDigits(image: PixelImage, box: SpeedBox): SpeedReading {
  // The sign border sometimes extends a couple of pixels into its neighbor.
  const unit = readUnit(image, box)
  if (!unit) return { unit: null, current: null, limit: null }
  return {
    unit,
    current: readNumber(tile(image, box.current, false, !!box.limit), 0, unit === 'mph' ? 160 : 260),
    limit: box.limit ? readNumber(tile(image, box.limit, true, false), 5, unit === 'mph' ? 100 : 160) : null
  }
}

/** Require one unambiguous panel. Never combine fields from different regions. */
export function readSpeedPanel(image: PixelImage, boxes: SpeedBox[]) {
  let match: { reading: SpeedReading; index: number } | undefined
  let sawUnit = false
  for (const [index, box] of boxes.entries()) {
    const reading = readSpeedDigits(image, box)
    if (!reading.unit) continue
    sawUnit = true
    if (reading.current == null && reading.limit == null) continue
    if (!match) {
      match = { reading, index }
      continue
    }
    // A single widget may match both the sign and standalone geometries.
    // Accept the duplicate only if it confirms the same speed and unit.
    const first = boxes[match.index]
    const samePanel = first.limit && !box.limit &&
      Math.abs(first.unit.x - box.unit.x) < first.unit.width / 2 &&
      Math.abs(first.unit.y - box.unit.y) < first.unit.height / 2
    if (!samePanel || reading.unit !== match.reading.unit || reading.current !== match.reading.current) {
      return 'ambiguous'
    }
  }
  return match ?? (sawUnit ? 'noDigits' : 'noUnit')
}
