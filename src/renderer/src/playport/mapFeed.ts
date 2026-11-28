/** Availability of the separate map feed, not a guess at the foreground app. */
export class MapFeedAvailability {
  private sessionActive = false
  private streamActive = true
  private hasFrame = false
  private available = false

  constructor(private readonly changed: (available: boolean) => void) {}

  session(active: boolean): void {
    if (active !== this.sessionActive) {
      this.hasFrame = false
      this.streamActive = true
    }
    this.sessionActive = active
    this.publish()
  }

  stream(active: boolean): void {
    this.streamActive = active
    if (!active) this.hasFrame = false
    this.publish()
  }

  frame(): void {
    if (this.sessionActive && this.streamActive) this.hasFrame = true
    this.publish()
  }

  private publish(): void {
    const next = this.sessionActive && this.streamActive && this.hasFrame
    if (next === this.available) return
    this.available = next
    this.changed(next)
  }
}
