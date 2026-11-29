import { appendFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const privateKey = /password|passphrase|token|secret|credential|authorization|private.?key|link.?key|\bpsk\b|\bltk\b|\birk\b/i

export function redactDiagnostic(value: unknown, secrets: string[] = [], depth = 0): unknown {
  if (depth > 7) return '[depth limit]'
  if (typeof value === 'string') {
    let text = value.slice(0, 8000)
    for (const secret of secrets) if (secret.length >= 4) text = text.split(secret).join('[REDACTED]')
    return text.replace(/([?&](?:token|password|key|secret)=)[^\s&"']+/gi, '$1[REDACTED]')
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
  }
  if (value instanceof Error) return redactDiagnostic({ name: value.name, message: value.message, stack: value.stack }, secrets, depth + 1)
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redactDiagnostic(v, secrets, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 100)
    .map(([key, item]) => [key, privateKey.test(key) ? '[REDACTED]' : redactDiagnostic(item, secrets, depth + 1)]))
  return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value
}

type Options = { flag?: string; directory?: string; secrets?: string[]; cacheMs?: number; segmentBytes?: number; cacheBytes?: number }

/** Bounded, batched technical events. Never write raw video/audio or RPC arguments. */
export class RecordingLog {
  private readonly flag: string
  readonly directory: string
  private readonly boot: string
  private readonly timer: ReturnType<typeof setInterval>
  private nextCheck = 0
  private traceId: string | null = null
  private secrets: string[]
  private queue: Array<{ file: string; line: string }> = []
  private sequence = 0
  private segment = 0
  private segmentSize = 0
  private queuedBytes = 0
  private writing: Promise<void> | null = null
  dropped = 0
  ui: Record<string, unknown> | null = null
  uiUpdatedMs = 0

  constructor(private readonly options: Options = {}) {
    this.flag = options.flag || process.env.ROUND_CARPLAY_RECORDING_FLAG || '/etc/round-carplay/recording.json'
    this.directory = options.directory || process.env.ROUND_CARPLAY_RECORDING_EVENTS || join(homedir(), '.local/share/round-carplay-pi/diagnostics/events')
    try { this.boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } catch { this.boot = 'development' }
    this.secrets = options.secrets || []
    this.refreshSecrets()
    this.timer = setInterval(() => { void this.flush() }, 100)
    this.timer.unref()
  }

  enabled(): boolean {
    if (Date.now() < this.nextCheck) return this.traceId !== null
    this.nextCheck = Date.now() + (this.options.cacheMs ?? 1000)
    try {
      const value = JSON.parse(readFileSync(this.flag, 'utf8'))
      const id = value.enabled && /^[a-zA-Z0-9_-]{1,80}$/.test(value.id) ? value.id as string : null
      if (id !== this.traceId) { this.segment = 0; this.segmentSize = 0 }
      this.traceId = id
    } catch { this.traceId = null }
    return this.traceId !== null
  }

  refreshSecrets(): void {
    const collected = new Set(this.options.secrets || [])
    const collect = (v: unknown) => {
      if (!v || typeof v !== 'object') return
      for (const [key, value] of Object.entries(v)) {
        if (privateKey.test(key) && typeof value === 'string' && value.length >= 4) collected.add(value)
        else if (value && typeof value === 'object') collect(value)
      }
    }
    for (const file of [join(homedir(), '.config/round-carplay-deploy/settings.json'), '/etc/round-carplay/network.json',
      join(homedir(), '.local/share/round-carplay-pi/private/brightness.json')]) {
      try { collect(JSON.parse(readFileSync(file, 'utf8'))) } catch {}
    }
    this.secrets = [...collected]
  }

  record(source: string, event: string, detail: unknown = {}): void {
    try {
    if (!this.enabled()) return
    if (!existsSync(this.directory)) { mkdirSync(this.directory, { recursive: true, mode: 0o700 }); this.refreshSecrets() }
    if (this.queuedBytes > 2 * 1024 * 1024) { this.dropped++; return }
    const safe = redactDiagnostic(detail, this.secrets)
    const serialized = JSON.stringify(safe)
    const row = { schema: 1, id: `${this.boot}:${process.pid}:${++this.sequence}`, traceId: this.traceId,
      wallMs: Date.now(), monoMs: Number(process.hrtime.bigint() / 1_000_000n), boot: this.boot,
      source: source.slice(0, 80), event: event.slice(0, 120),
      detail: serialized.length > 24_000 ? { truncated: true, summary: serialized.slice(0, 4000) } : safe }
    const line = JSON.stringify(row) + '\n'
    const file = join(this.directory, `${this.traceId}-${this.boot}-${process.pid}-${this.segment}.jsonl`)
    this.queue.push({ file, line }); this.queuedBytes += Buffer.byteLength(line)
    this.segmentSize += Buffer.byteLength(line)
    if (this.segmentSize > (this.options.segmentBytes ?? 16 * 1024 * 1024)) { this.segment++; this.segmentSize = 0 }
    } catch { this.dropped++ }
  }

  async flush(): Promise<void> {
    if (this.writing) { await this.writing; if (this.queue.length) return this.flush(); return }
    if (!this.queue.length) return
    const batch = this.queue.splice(0); this.queuedBytes = 0
    this.writing = (async () => {
      const grouped = new Map<string, string>()
      for (const item of batch) grouped.set(item.file, (grouped.get(item.file) || '') + item.line)
      for (const [file, data] of grouped) await appendFile(file, data, { mode: 0o600 })
      const files = readdirSync(this.directory).filter(f => f.endsWith('.jsonl')).map(name => {
        const file = join(this.directory, name); const s = statSync(file); return { file, size: s.size, time: s.mtimeMs }
      }).sort((a, b) => a.time - b.time)
      let total = files.reduce((n, f) => n + f.size, 0)
      while (files.length > 1 && total > (this.options.cacheBytes ?? 128 * 1024 * 1024)) {
        const oldest = files.shift()!; unlinkSync(oldest.file); total -= oldest.size
      }
    })().catch(() => { this.dropped += batch.length }).finally(() => { this.writing = null })
    await this.writing
  }

  browser(event: string, detail: unknown): void {
    if (event === 'ui.state' && detail && typeof detail === 'object') {
      this.ui = redactDiagnostic(detail, this.secrets) as Record<string, unknown>; this.uiUpdatedMs = Date.now()
    }
    this.record('browser', event, detail)
  }

  status(): unknown { return { enabled: this.enabled(), traceId: this.traceId, dropped: this.dropped, ui: this.ui, uiUpdatedMs: this.uiUpdatedMs } }
  async close(): Promise<void> { clearInterval(this.timer); await this.flush() }
}
