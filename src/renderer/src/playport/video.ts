import {
  annexBToAvcc,
  avcCodecString,
  VideoCodec,
  type VideoConfigMessage,
  type VideoFrameMessage
} from './protocol'
import { trace } from '../diagnostics'

/** Low-latency WebCodecs renderer for one PlayPort CarPlay screen stream. */
export class PlayPortVideo {
  private decoder: VideoDecoder | null = null
  private usesDescription = false
  private timestampUs = 0
  private configured = false
  private decoderConfig: VideoDecoderConfig | null = null
  private waitingForKeyframe = true
  private lastKeyframeRequest = -Infinity
  private freshAfterUs = -Infinity
  private currentConfig: VideoConfigMessage | null = null
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private recoveryDelayMs = 250
  private softwareFallback = false
  private generation = 0
  private streamType = 0

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onFrame: () => void,
    private readonly onError: (message: string) => void,
    private readonly requestKeyframe: () => void,
    private readonly onSourceFrame?: (frame: VideoFrame) => void,
    private readonly shouldPaint: () => boolean = () => true
  ) {}

  configure(message: VideoConfigMessage): void {
    this.streamType = message.streamType
    trace('video.configure', { stream: this.streamType, codec: message.codec, width: message.width, height: message.height, codecBytes: message.codecData.length })
    const previous = this.currentConfig
    if (previous &&
        previous.codec === message.codec && previous.width === message.width && previous.height === message.height &&
        previous.codecData.length === message.codecData.length &&
        previous.codecData.every((byte, index) => byte === message.codecData[index])) return
    this.close()
    if (typeof VideoDecoder === 'undefined') {
      this.onError('This Chromium build does not expose WebCodecs VideoDecoder.')
      return
    }
    if (message.codec !== VideoCodec.H264) {
      this.onError('PlayPort must use H.264 for this display.')
      return
    }
    this.currentConfig = { ...message, codecData: message.codecData.slice() }
    this.usesDescription = message.codecData.length > 4
    this.timestampUs = 0
    this.createDecoder()
  }

  private createDecoder(): void {
    const message = this.currentConfig
    if (!message) return
    const generation = ++this.generation
    try {
      const decoder = new VideoDecoder({
        output: (frame) => {
          if (generation !== this.generation) { frame.close(); return }
          this.draw(frame)
        },
        error: (error) => {
          if (generation !== this.generation) return
          this.recover(error, true)
        }
      })
      this.decoder = decoder
      const configuration: VideoDecoderConfig = {
        codec: avcCodecString(message.codecData),
        codedWidth: message.width,
        codedHeight: message.height,
        hardwareAcceleration: this.softwareFallback ? 'prefer-software' : 'prefer-hardware',
        optimizeForLatency: true,
        ...(this.usesDescription ? { description: message.codecData } : {})
      }
      decoder.configure(configuration)
      trace('video.decoder.ready', { stream: this.streamType, generation, codec: configuration.codec, acceleration: configuration.hardwareAcceleration })
      this.decoderConfig = configuration
      this.configured = true
      this.waitingForKeyframe = true
      // Resizing clears the canvas. Keep the last good image through codec
      // updates and recovery; draw() resizes only when a new frame is ready.
      this.onError('')
    } catch (error) {
      this.recover(error, true)
    }
  }

  push(message: VideoFrameMessage): void {
    if (!this.decoder || !this.configured) { trace('video.frame.dropped', { stream: message.streamType, reason: 'unconfigured', bytes: message.data.length }); return }
    if (this.decoder.state !== 'configured') {
      this.recover(new Error('Video decoder stopped.'), true)
      return
    }
    // A slow Pi decoder must not retain an ever-growing history of frames.
    // Reset the H.264 reference chain and resume only at a fresh keyframe.
    if (this.decoder.decodeQueueSize >= 6 && this.decoderConfig) {
      trace('video.queue.reset', { stream: this.streamType, size: this.decoder.decodeQueueSize })
      try {
        this.decoder.reset()
        this.decoder.configure(this.decoderConfig)
        this.waitingForKeyframe = true
      } catch (error) {
        this.recover(error, true)
        return
      }
    }
    if (this.waitingForKeyframe && !message.keyframe) {
      trace('video.frame.dropped', { stream: this.streamType, reason: 'waiting-for-keyframe', bytes: message.data.length })
      this.requestRecoveryKeyframe()
      return
    }
    if (message.keyframe) this.waitingForKeyframe = false
    const data = this.usesDescription ? annexBToAvcc(message.data) : message.data
    if (!data.length) return
    this.timestampUs += 16_667
    try {
      this.decoder.decode(new EncodedVideoChunk({
        type: message.keyframe ? 'key' : 'delta',
        timestamp: this.timestampUs,
        data
      }))
      trace('video.frame.submitted', { stream: this.streamType, timestampUs: this.timestampUs, keyframe: message.keyframe,
        bytes: data.length, queueSize: this.decoder.decodeQueueSize, generation: this.generation })
    } catch (error) {
      this.recover(error, false)
    }
  }

  private requestRecoveryKeyframe(): void {
    const now = performance.now()
    if (now - this.lastKeyframeRequest > 1_000) {
      this.lastKeyframeRequest = now
      trace('video.keyframe.request', { stream: this.streamType })
      this.requestKeyframe()
    }
  }

  private recover(error: unknown, fallback: boolean): void {
    if (!this.currentConfig || this.recoveryTimer !== null) return
    this.onError(error instanceof Error ? error.message : String(error))
    trace('video.decoder.recovery', { stream: this.streamType, error: String(error), fallback, generation: this.generation, retryDelay: this.recoveryDelayMs })
    this.softwareFallback ||= fallback
    this.configured = false
    this.waitingForKeyframe = true
    ++this.generation
    if (this.decoder) {
      try { this.decoder.close() } catch {}
      this.decoder = null
    }
    // A failed decoder is closed by WebCodecs: requesting IDRs alone cannot
    // revive it. Rebuild with bounded backoff, then ask for a fresh reference.
    const delay = this.recoveryDelayMs
    this.recoveryDelayMs = Math.min(delay * 2, 5_000)
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null
      this.createDecoder()
      if (this.configured) this.requestRecoveryKeyframe()
    }, delay)
  }

  close(): void {
    trace('video.decoder.closed', { stream: this.streamType, generation: this.generation })
    ++this.generation
    if (this.recoveryTimer !== null) clearTimeout(this.recoveryTimer)
    this.recoveryTimer = null
    this.recoveryDelayMs = 250
    this.softwareFallback = false
    this.configured = false
    this.decoderConfig = null
    this.currentConfig = null
    this.waitingForKeyframe = true
    this.lastKeyframeRequest = -Infinity
    this.freshAfterUs = -Infinity
    if (this.decoder) {
      try { this.decoder.close() } catch {}
    }
    this.decoder = null
  }

  restartAtKeyframe(): void {
    try {
      if (this.decoder?.state === 'configured' && this.decoderConfig) {
        this.decoder.reset()
        this.decoder.configure(this.decoderConfig)
      }
    } catch (error) {
      this.recover(error, true)
      return
    }
    this.waitingForKeyframe = true
    this.requestKeyframe()
  }

  /** Keep H.264 references warm; queued frames must not confirm a new UI request. */
  waitForFreshFrame(): void {
    this.freshAfterUs = this.timestampUs
    this.requestKeyframe()
  }

  private draw(frame: VideoFrame): void {
    const started = performance.now()
    try {
      if (!this.shouldPaint()) {
        // Keep H.264 references and feed availability current without resizing
        // or uploading an invisible canvas at the source's full resolution.
        trace('video.frame.hidden', { stream: this.streamType, timestampUs: frame.timestamp, generation: this.generation })
        this.recoveryDelayMs = 250
        if (frame.timestamp > this.freshAfterUs) this.onFrame()
        this.onSourceFrame?.(frame)
        return
      }
      // Resample the full frame at the canvas's displayed pixel size. Keeping
      // a 512px backing store leaves all enlargement to the CSS compositor.
      // clientWidth/Height exclude the dashboard's HDMI aspect correction;
      // that correction must remain a separate, final presentation transform.
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
      const width = Math.max(1, Math.round((this.canvas.clientWidth || frame.displayWidth) * pixelRatio))
      const height = Math.max(1, Math.round((this.canvas.clientHeight || frame.displayHeight) * pixelRatio))
      if (this.canvas.width !== width) this.canvas.width = width
      if (this.canvas.height !== height) this.canvas.height = height
      const context = this.canvas.getContext('2d', { alpha: false, desynchronized: true })
      if (context) {
        // Resizing a canvas resets these flags, so apply them after resizing.
        context.imageSmoothingEnabled = true
        context.imageSmoothingQuality = 'high'
        context.drawImage(frame, 0, 0, width, height)
        trace('video.frame.drawn', { stream: this.streamType, timestampUs: frame.timestamp, width, height,
          durationMs: performance.now() - started, generation: this.generation })
        this.recoveryDelayMs = 250
      } else {
        this.onError('Video canvas is unavailable.')
        this.requestRecoveryKeyframe()
        return
      }
      if (frame.timestamp > this.freshAfterUs) this.onFrame()
      this.onSourceFrame?.(frame)
    } finally {
      frame.close()
    }
  }
}
