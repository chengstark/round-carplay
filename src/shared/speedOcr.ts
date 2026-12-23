export type SpeedUnit = 'mph' | 'km/h'
export type SpeedOcrWord = { text: string; confidence: number; x: number; y: number; width: number; height: number }
export type SpeedReading = { limit: number | null; current: number | null; unit: SpeedUnit | null }
export const EMPTY_SPEED: SpeedReading = { limit: null, current: null, unit: null }
// Main CarPlay's round-safe app window, upper right; includes both expanded and collapsed toolbars.
export const SPEED_CROP = { x: .62, y: .145, width: .25, height: .29 }

/** Three independently prepared tiles: limit, current speed, unit. Never infer a missing value. */
export function parseSpeedTiles(words: SpeedOcrWord[], hasLimit: boolean): SpeedReading {
  const trusted = words.filter(w => Number.isFinite(w.confidence) && w.confidence >= .8 &&
    [w.x, w.y, w.width, w.height].every(Number.isFinite) && w.width > 0 && w.height > 0)
  const center = (w: SpeedOcrWord) => w.x + w.width / 2
  const units = trusted.filter(w => center(w) > 2 / 3 && /^(mph|kph|kmh|km\s*\/\s*h)$/i.test(w.text.trim()))
  if (units.length !== 1) return { ...EMPTY_SPEED }
  const u = units[0]
  const unit: SpeedUnit = /^mph$/i.test(u.text.trim()) ? 'mph' : 'km/h'
  // Reject split numbers, partial digits and text that crosses into another tile.
  const numericTile = (index: number, min: number, max: number) => {
    const matches = words.filter(w => center(w) >= index / 3 && center(w) < (index + 1) / 3)
    const w = matches[0]
    if (matches.length !== 1 || !trusted.includes(w) || !/^(0|[1-9]\d{0,2})$/.test(w.text) ||
        w.x < index / 3 || w.x + w.width > (index + 1) / 3) return null
    const value = Number(w.text)
    return value >= min && value <= max ? value : null
  }
  return {
    limit: hasLimit ? numericTile(0, 5, unit === 'mph' ? 100 : 160) : null,
    current: numericTile(1, 0, unit === 'mph' ? 160 : 260),
    unit,
  }
}

export const MAX_SAMPLE_AGE_MS = 2500

/** Confirm signs exactly. For speed, require two nearby readings in the same unit. */
export class StableSpeedReading {
  private previous: SpeedReading = { ...EMPTY_SPEED }
  private lastAt = -Infinity

  accept(next: SpeedReading, sampledAt = performance.now()): SpeedReading {
    const elapsed = sampledAt - this.lastAt
    const consistent = elapsed >= 0 && elapsed < MAX_SAMPLE_AGE_MS && next.unit != null &&
      next.unit === this.previous.unit
    // Allow changing digits during acceleration and braking. Never extrapolate.
    const maxChange = (next.unit === 'mph' ? 12 : 20) * Math.min(1.5, elapsed / 1000) + 1
    const result = {
      unit: next.unit,
      limit: consistent && next.limit === this.previous.limit ? next.limit : null,
      current: consistent && next.current != null && this.previous.current != null &&
        Math.abs(next.current - this.previous.current) <= maxChange ? next.current : null,
    }
    this.lastAt = sampledAt
    this.previous = { ...next }
    return result
  }
  reset(): void {
    this.previous = { ...EMPTY_SPEED }
    this.lastAt = -Infinity
  }
}
