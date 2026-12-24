import { io, type Socket } from 'socket.io-client'
import type { RuntimeKind } from '../../../main/runtime/RuntimeSwitchService'
import type { CarplayApi } from '../../../shared/carplayApiTypes'
import { trace, startDiagnostics } from '../diagnostics'

type RpcReply = { ok: true; value: unknown } | { ok: false; error: string }
type Listener = (...args: any[]) => void

if (!window.carplay) installBrowserApi()

function installBrowserApi(): void {
  startDiagnostics()
  const socket = io(window.location.origin, {
    transports: ['websocket'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 500,
    reconnectionDelayMax: 3_000
  })
  socket.on('connect', () => trace('rpc.socket.connected', { socketId: socket.id }))
  socket.on('disconnect', reason => trace('rpc.socket.disconnected', { reason }))
  socket.on('connect_error', error => trace('rpc.socket.error', { message: error.message }))

  const usbHandlers = new Set<Listener>()
  const usbQueue: unknown[] = []
  let videoHandler: Listener | null = null
  const videoQueue: unknown[] = []
  const assembleVideo = createChunkAssembler(20 * 1024 * 1024)

  socket.on('usb-event', (payload) => {
    if (usbHandlers.size) usbHandlers.forEach((handler) => handler(undefined, payload))
    else pushBounded(usbQueue, payload, 32)
  })
  socket.on('carplay-video-chunk', (payload) => {
    const normalized = assembleVideo(payload)
    if (!normalized) return
    if (videoHandler) videoHandler(normalized)
    else pushBounded(videoQueue, normalized, 64)
  })
  const api: CarplayApi = {
    brightness: {
      getStatus: () => rpc(socket, 'brightness.getStatus'),
      start: (direction) => rpc(socket, 'brightness.start', direction),
      stop: (immediate) => rpc(socket, 'brightness.stop', immediate)
    },
    quit: () => rpc(socket, 'quit'),
    onUSBResetStatus: (callback) => {
      socket.on('usb-reset-start', (value) => callback(undefined, value))
      socket.on('usb-reset-done', (value) => callback(undefined, value))
    },
    usb: {
      forceReset: () => rpc(socket, 'usb.forceReset'),
      detectDongle: () => rpc(socket, 'usb.detectDongle'),
      getDeviceInfo: () => rpc(socket, 'usb.getDeviceInfo'),
      getLastEvent: () => rpc(socket, 'usb.getLastEvent'),
      listenForEvents: (callback) => {
        usbHandlers.add(callback)
        usbQueue.splice(0).forEach((payload) => callback(undefined, payload))
      },
      unlistenForEvents: (callback) => usbHandlers.delete(callback)
    },
    settings: {
      get: () => rpc(socket, 'settings.get'),
      save: (settings) => rpc(socket, 'settings.save', settings),
      onUpdate: (callback) =>
        addListener(socket, 'settings', (settings) => callback(undefined, settings))
    },
    gps: {
      getState: () => rpc(socket, 'gps.getState'),
      onState: (callback) => addListener(socket, 'gps-state', callback)
    },
    network: {
      scanWifi: () => rpcWithTimeout(socket, 80_000, 'network.scanWifi'),
      connectWifi: (ssid, password) =>
        rpcWithTimeout(socket, 160_000, 'network.connectWifi', ssid, password),
      getIpAddresses: () => rpc(socket, 'network.getIpAddresses'),
      getWifiMode: () => kioskControl(socket, 'status', 6_000),
      setWifiMode: (mode) => kioskControl(socket, mode, 125_000)
    },
    bluetooth: {
      scan: () => rpcWithTimeout(socket, 30_000, 'bluetooth.scan'),
      connect: (address) => rpcWithTimeout(socket, 60_000, 'bluetooth.connect', address),
      disconnect: (address) => rpcWithTimeout(socket, 30_000, 'bluetooth.disconnect', address)
    },
    update: {
      getStatus: () => rpc(socket, 'update.getStatus'),
      start: () => rpcWithTimeout(socket, 15 * 60_000, 'update.start'),
      reboot: () => kioskControl(socket, 'reboot', 12_000),
      powerOff: () => rpc(socket, 'update.powerOff'),
      onStatus: (callback) => addListener(socket, 'system-update-status', callback)
    },
    runtime: {
      getStatus: () => rpc(socket, 'runtime.getStatus'),
      switchTo: (target: RuntimeKind) => rpc(socket, 'runtime.switchTo', target)
    },
    ipc: {
      start: () => rpc(socket, 'carplay.start'),
      stop: () => rpc(socket, 'carplay.stop'),
      sendFrame: () => rpc(socket, 'carplay.sendFrame'),
      sendTouch: (x, y, action) => void rpc(socket, 'carplay.sendTouch', x, y, action),
      sendKeyCommand: (key) => void rpc(socket, 'carplay.sendKeyCommand', key),
      onEvent: (callback) =>
        addListener(socket, 'carplay-event', (payload) => callback(undefined, payload)),
      onVideoChunk: (handler) => {
        videoHandler = handler
        videoQueue.splice(0).forEach(handler)
      }
    }
  }

  window.carplay = api
}

async function kioskControl<T>(socket: Socket, action: 'status' | 'carplay' | 'internet' | 'reboot', timeout: number): Promise<T> {
  const response = await fetch('/api/kiosk-control?action=' + action, {
    method: 'POST', headers: { 'X-Kiosk-Control': '1' }, mode: 'same-origin',
    signal: AbortSignal.timeout(timeout), redirect: 'error'
  })
  // Other browser deployments lack the Pi handler. Never replay a command on timeout.
  if (response.status === 404) {
    if (action === 'status') return rpcWithTimeout(socket, timeout, 'network.getWifiMode')
    if (action === 'reboot') return rpcWithTimeout(socket, timeout, 'update.reboot')
    return rpcWithTimeout(socket, timeout, 'network.setWifiMode', action)
  }
  if (!response.ok) throw new Error('Dashboard control unavailable. Reload the dashboard and try again.')
  return response.json()
}

function rpc<T>(socket: Socket, method: string, ...args: unknown[]): Promise<T> {
  return rpcWithTimeout(socket, 30_000, method, ...args)
}

function rpcWithTimeout<T>(
  socket: Socket,
  timeout: number,
  method: string,
  ...args: unknown[]
): Promise<T> {
  const diagnosticId = crypto.randomUUID()
  const started = performance.now()
  trace('rpc.request', { id: diagnosticId, method, mode: method === 'network.setWifiMode' ? args[0] : undefined })
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      trace('rpc.timeout', { id: diagnosticId, method, durationMs: performance.now() - started })
      reject(new Error(`${method} timed out`))
    }, timeout)
    socket.emit('rpc', { method, args, diagnosticId }, (reply: RpcReply) => {
      window.clearTimeout(timer)
      trace('rpc.reply', { id: diagnosticId, method, ok: reply?.ok, error: reply?.ok ? undefined : reply?.error, durationMs: performance.now() - started })
      if (reply?.ok) resolve(reply.value as T)
      else reject(new Error(reply?.error || `${method} failed`))
    })
  })
}

function addListener(socket: Socket, event: string, listener: Listener): () => void {
  socket.on(event, listener)
  return () => socket.off(event, listener)
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (value && typeof value === 'object' && 'data' in value && Array.isArray((value as any).data)) {
    return Uint8Array.from((value as any).data)
  }
  return new Uint8Array()
}

function createChunkAssembler(maximumBytes: number): (payload: any) => any | null {
  type Assembly = { buffer: Uint8Array; received: number; total: number }
  const pending = new Map<string, Assembly>()

  return (payload: any): any | null => {
    if (!payload || payload.chunk == null) return payload

    const chunk = toUint8Array(payload.chunk)
    const id = typeof payload.id === 'string' ? payload.id : ''
    const offset = Number(payload.offset)
    const total = Number(payload.total)

    if (
      !id ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(total) ||
      offset < 0 ||
      total <= 0 ||
      total > maximumBytes ||
      offset + chunk.byteLength > total
    ) {
      return { ...payload, chunk: new Uint8Array(chunk) }
    }

    if (offset === 0 && chunk.byteLength === total) {
      return { ...payload, chunk: new Uint8Array(chunk) }
    }

    let assembly = pending.get(id)
    if (offset === 0) {
      assembly = { buffer: new Uint8Array(total), received: 0, total }
      pending.set(id, assembly)
      while (pending.size > 4) pending.delete(pending.keys().next().value as string)
    }

    // WebSocket delivery is ordered. A missing volatile chunk makes the frame
    // unusable, so discard it rather than sending corrupt H.264/PCM downstream.
    if (!assembly || assembly.total !== total || offset !== assembly.received) {
      pending.delete(id)
      return null
    }

    assembly.buffer.set(chunk, offset)
    assembly.received += chunk.byteLength
    if (assembly.received !== total) return null

    pending.delete(id)
    return {
      ...payload,
      offset: 0,
      isLast: true,
      chunk: assembly.buffer
    }
  }
}

function pushBounded(queue: unknown[], value: unknown, maximum: number): void {
  if (queue.length >= maximum) queue.splice(0, queue.length - maximum + 1)
  queue.push(value)
}
