type Point = { x: number; y: number }

/** Consumes two-finger display gestures, with coordinates relative to display width. */
export class MapPinchGesture {
  private points = new Map<number, Point>()
  private initialDistance = 0
  private expanded = false
  private cancelled = false
  private consumed = false
  private target: boolean | null = null

  get isMultitouch(): boolean { return this.consumed }
  get pointerIds(): number[] { return [...this.points.keys()] }

  start(id: number, x: number, y: number, expanded: boolean): void {
    if (this.points.size === 0) this.expanded = expanded
    this.points.set(id, { x, y })
    if (this.points.size === 2) {
      this.consumed = true
      this.initialDistance = this.distance()
      if (this.initialDistance < 0.06) this.cancelled = true
    } else if (this.points.size > 2) {
      this.cancelled = true
      this.target = null
    }
  }

  move(id: number, x: number, y: number): void {
    if (!this.points.has(id)) return
    this.points.set(id, { x, y })
    if (this.points.size !== 2 || this.cancelled) return
    const distance = this.distance()
    const delta = distance - this.initialDistance
    const ratio = distance / this.initialDistance
    this.target = !this.expanded && delta >= 0.07 && ratio >= 1.2 ? true : null
  }

  end(id: number, cancelled = false): boolean | null {
    if (!this.points.has(id)) return null
    this.points.delete(id)
    if (cancelled) this.cancelled = true
    if (this.points.size > 0) return null
    const result = this.cancelled ? null : this.target
    this.reset()
    return result
  }

  reset(): void {
    this.points.clear()
    this.initialDistance = 0
    this.cancelled = false
    this.consumed = false
    this.target = null
  }

  private distance(): number {
    const [a, b] = [...this.points.values()]
    return Math.hypot(b.x - a.x, b.y - a.y)
  }
}

/** Double tap on the expanded map, excluding drags, holds and cancelled input. */
export class MapDoubleTap {
  private down: (Point & { id: number; time: number }) | null = null
  private previous: (Point & { time: number }) | null = null

  start(id: number, x: number, y: number, time: number): void {
    this.down = { id, x, y, time }
  }

  move(id: number, x: number, y: number): void {
    if (this.down?.id === id && Math.hypot(x - this.down.x, y - this.down.y) > 0.035) this.reset()
  }

  end(id: number, x: number, y: number, time: number): boolean {
    const down = this.down
    if (!down || down.id !== id) return false
    this.down = null
    if (time < down.time || time - down.time > 250 || Math.hypot(x - down.x, y - down.y) > 0.035) {
      this.reset()
      return false
    }
    const previous = this.previous
    if (previous && time >= previous.time && time - previous.time <= 350 &&
        Math.hypot(x - previous.x, y - previous.y) <= 0.065) {
      this.reset()
      return true
    }
    this.previous = { x, y, time }
    return false
  }

  reset(): void { this.down = null; this.previous = null }
}
