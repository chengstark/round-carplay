import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { WebSocketServer, type RawData } from 'ws'

export type PlayPortBridgeOptions = {
  upstreamUrl?: string
  allowSelfSignedCertificate: boolean
  allowOrigin(origin: string | undefined): boolean
  recordingEnabled?(): boolean
  record?(event: string, detail: unknown): void
}

/**
 * Same-origin WebSocket bridge between the Chromium kiosk and the PlayPort
 * companion service. PlayPort remains headless: the browser never loads its
 * HTML application, handles its certificate, or learns its access token.
 */
export class PlayPortBridge {
  private readonly server = new WebSocketServer({ noServer: true, perMessageDeflate: false })

  constructor(
    httpServer: HttpServer,
    private readonly options: PlayPortBridgeOptions
  ) {
    httpServer.on('upgrade', (request, socket, head) => this.handleUpgrade(request, socket, head))
    this.server.on('connection', (client, request) => this.connect(client, request))
  }

  get configured(): boolean {
    return Boolean(this.options.upstreamUrl)
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url || '/', 'http://127.0.0.1')
    if (url.pathname !== '/playport') return

    if (!this.options.allowOrigin(request.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    this.server.handleUpgrade(request, socket, head, (client) => {
      this.server.emit('connection', client, request)
    })
  }

  private connect(client: WebSocket, request: IncomingMessage): void {
    const clientId = new URL(request.url || '/', 'http://127.0.0.1').searchParams.get('client')?.slice(0, 96)
    const log = (event: string, detail: unknown = {}) => this.options.record?.(event, { clientId, ...detail as object })
    log('browser.connected')
    const upstreamUrl = this.options.upstreamUrl
    if (!upstreamUrl) {
      client.send(JSON.stringify({
        type: 'bridge',
        sessionActive: false,
        message: 'PlayPort is not configured'
      }))
      client.close(1013, 'PlayPort is not configured')
      return
    }

    const upstream = new WebSocket(upstreamUrl, {
      perMessageDeflate: false,
      rejectUnauthorized: !this.options.allowSelfSignedCertificate
    })

    const closeBoth = (code = 1000, reason = 'bridge closed') => {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        client.close(code, reason)
      }
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        upstream.close(code, reason)
      }
    }

    upstream.on('open', () => {
      log('upstream.connected')
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: 'bridge', sessionActive: true }))
      }
    })
    upstream.on('message', (data: RawData, isBinary: boolean) => {
      if (this.options.recordingEnabled?.()) log('upstream.message', messageSummary(data, isBinary))
      if (client.readyState !== WebSocket.OPEN) return
      client.send(data, { binary: isBinary })
    })
    upstream.on('close', (code, reason) => {
      log('upstream.closed', { code, reason: reason.toString() })
      if (client.readyState === WebSocket.OPEN) {
        client.close(webSocketCloseCode(code), reason.toString() || 'PlayPort disconnected')
      }
    })
    upstream.on('error', (error) => {
      log('upstream.error', { message: error.message })
      console.warn('[PlayPortBridge] Upstream connection failed', error.message)
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({
          type: 'bridge',
          sessionActive: false,
          message: error.message
        }))
      }
      closeBoth(1011, 'PlayPort connection failed')
    })

    client.on('message', (data: RawData, isBinary: boolean) => {
      if (this.options.recordingEnabled?.()) log('browser.message', messageSummary(data, isBinary))
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary })
    })
    client.on('close', (code, reason) => { log('browser.closed', { code, reason: reason.toString() }); closeBoth() })
    client.on('error', (error) => { log('browser.error', { message: error.message }); closeBoth(1011, 'browser connection failed') })
  }
}

function messageSummary(data: RawData, binary: boolean): unknown {
  const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  if (!binary) { try { return { binary: false, bytes: bytes.length, control: JSON.parse(bytes.toString('utf8')) } } catch { return { binary: false, bytes: bytes.length, invalidJson: true } } }
  return { binary: true, bytes: bytes.length, wireType: bytes[0], streamType: bytes[1],
    keyframe: bytes[0] === 2 ? Boolean(bytes[2]) : undefined,
    codec: [1, 3].includes(bytes[0]) ? bytes[2] : undefined,
    width: bytes[0] === 1 && bytes.length >= 12 ? bytes.readUInt32LE(3) : undefined,
    height: bytes[0] === 1 && bytes.length >= 12 ? bytes.readUInt32LE(7) : undefined }
}

function webSocketCloseCode(code: number): number {
  const protocolCode = code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)
  const applicationCode = code >= 3000 && code <= 4999
  return protocolCode || applicationCode ? code : 1012
}
