const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
function load(relative, dependencies = {}) {
  const filename = path.resolve(__dirname, relative)
  const m = new Module(filename, module)
  m.filename = filename; m.paths = module.paths
  const original = m.require.bind(m)
  m.require = name => dependencies[name] || original(name)
  m._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, filename)
  return m.exports
}
const protocol = load('../src/renderer/src/playport/protocol.ts')
const { PlayPortVideo } = load('../src/renderer/src/playport/video.ts', { './protocol': protocol, '../diagnostics': { trace() {} } })

test('slow decoding stays bounded and waits for a new H.264 reference frame after reset', t => {
  const previousDecoder = global.VideoDecoder, previousChunk = global.EncodedVideoChunk
  t.after(() => { global.VideoDecoder = previousDecoder; global.EncodedVideoChunk = previousChunk })
  let decoder, requests = 0
  global.VideoDecoder = class {
    state = 'unconfigured'; decodeQueueSize = 0; resets = 0; frames = []
    constructor() { decoder = this }
    configure() { this.state = 'configured' }
    reset() { this.decodeQueueSize = 0; this.resets++; this.state = 'unconfigured' }
    decode(chunk) { this.frames.push(chunk); this.decodeQueueSize++ }
    close() { this.state = 'closed' }
  }
  global.EncodedVideoChunk = class { constructor(value) { Object.assign(this, value) } }
  const player = new PlayPortVideo({}, () => {}, error => assert.equal(error, ''), () => requests++)
  player.configure({ codec: 1, width: 512, height: 512, codecData: new Uint8Array(), streamType: 111 })
  const frame = keyframe => ({ keyframe, data: Uint8Array.from([0, 0, 0, 1, keyframe ? 0x65 : 0x41]) })
  for (let i = 0; i < 20; i++) player.push(frame(false))
  assert.equal(decoder.frames.length, 0, 'startup deltas cannot establish decoder references')
  player.push(frame(true))
  for (let i = 0; i < 100; i++) player.push(frame(false))
  assert.equal(decoder.resets, 1)
  assert.equal(decoder.decodeQueueSize, 0)
  assert.equal(decoder.frames.length, 6)
  assert.equal(requests, 1, 'keyframe requests must not flood the host')
  player.push(frame(true))
  assert.equal(decoder.decodeQueueSize, 1)
  assert.equal(decoder.frames.at(-1).type, 'key')
  const beforeRefresh = decoder.frames.length
  player.restartAtKeyframe()
  assert.equal(decoder.resets, 2, 'explicit stream recovery discards queued frames')
  player.push(frame(false))
  assert.equal(decoder.frames.length, beforeRefresh)
  player.push(frame(true))
  assert.equal(decoder.frames.length, beforeRefresh + 1)
  player.close()
})

test('app switching keeps the decoder warm and only fresh submitted frames confirm readiness', t => {
  const saved = { VideoDecoder: global.VideoDecoder, EncodedVideoChunk: global.EncodedVideoChunk, window: global.window }
  t.after(() => Object.assign(global, saved))
  global.window = { devicePixelRatio: 1 }
  let decoder, ready = 0, requests = 0, closed = 0
  global.VideoDecoder = class {
    state = 'unconfigured'; decodeQueueSize = 0; frames = []; resets = 0
    constructor(callbacks) { decoder = this; this.output = callbacks.output }
    configure() { this.state = 'configured' }
    reset() { this.resets++ }
    decode(chunk) { this.frames.push(chunk) }
    close() { this.state = 'closed' }
  }
  global.EncodedVideoChunk = class { constructor(value) { Object.assign(this, value) } }
  const canvas = { clientWidth: 512, clientHeight: 512, getContext: () => ({ drawImage() {} }) }
  const player = new PlayPortVideo(canvas, () => ready++, error => assert.equal(error, ''), () => requests++)
  player.configure({ codec: 1, width: 512, height: 512, codecData: new Uint8Array(), streamType: 110 })
  const packet = keyframe => ({ keyframe, data: Uint8Array.from([0, 0, 0, 1, keyframe ? 0x65 : 0x41]) })
  player.push(packet(true))
  player.push(packet(false))
  const initialDecoder = decoder
  player.configure({ codec: 1, width: 512, height: 512, codecData: new Uint8Array(), streamType: 110 })
  assert.equal(decoder, initialDecoder, 'repeated identical codec headers preserve the decoder and queued frames')
  player.waitForFreshFrame()
  for (const chunk of decoder.frames) decoder.output({ timestamp: chunk.timestamp, displayWidth: 512, displayHeight: 512, close: () => closed++ })
  assert.equal(ready, 0, 'frames queued before the acknowledgement cannot reveal the overlay')
  player.push(packet(false))
  decoder.output({ timestamp: decoder.frames.at(-1).timestamp, displayWidth: 512, displayHeight: 512, close: () => closed++ })
  assert.equal(ready, 1, 'the next delta frame can reveal the overlay without waiting for an IDR')
  assert.equal(decoder.resets, 0)
  assert.equal(requests, 1)
  assert.equal(closed, 3)
  player.configure({ codec: 1, width: 1024, height: 1024, codecData: new Uint8Array(), streamType: 110 })
  assert.notEqual(decoder, initialDecoder, 'an actual stream configuration change still rebuilds the decoder')
  assert.equal(initialDecoder.state, 'closed')
  player.close()
})

test('hidden map frames keep decoding without painting and reveal the next delta without a restart', t => {
  const saved = { VideoDecoder: global.VideoDecoder, EncodedVideoChunk: global.EncodedVideoChunk, window: global.window }
  t.after(() => Object.assign(global, saved))
  global.window = { devicePixelRatio: 1 }
  let decoder, paint = false, drawn = 0, ready = 0, closed = 0, requests = 0
  global.VideoDecoder = class {
    state = 'unconfigured'; decodeQueueSize = 0; frames = []; resets = 0
    constructor(callbacks) { decoder = this; this.output = callbacks.output }
    configure() { this.state = 'configured' }
    reset() { this.resets++ }
    decode(chunk) { this.frames.push(chunk) }
    close() { this.state = 'closed' }
  }
  global.EncodedVideoChunk = class { constructor(value) { Object.assign(this, value) } }
  const canvas = { width: 480, height: 480, clientWidth: 0, clientHeight: 0,
    getContext() { assert.ok(paint, 'hidden map must not acquire a drawing context'); return { drawImage() { drawn++ } } } }
  const player = new PlayPortVideo(canvas, () => ready++, error => assert.equal(error, ''),
    () => requests++, undefined, () => paint)
  t.after(() => player.close())
  player.configure({ codec: 1, width: 1024, height: 1024, codecData: new Uint8Array(), streamType: 111 })
  const frame = keyframe => {
    player.push({ keyframe, data: Uint8Array.from([0, 0, 0, 1, keyframe ? 0x65 : 0x41]) })
    decoder.output({ timestamp: decoder.frames.at(-1).timestamp, displayWidth: 1024, displayHeight: 1024, close() { closed++ } })
  }
  frame(true); frame(false)
  assert.equal(ready, 2, 'decoded hidden frames must still establish map availability')
  assert.equal(drawn, 0)
  assert.equal(canvas.width, 480, 'hiding the map must not grow its bitmap to source resolution')
  assert.equal(canvas.height, 480)
  paint = true; canvas.clientWidth = canvas.clientHeight = 480
  frame(false)
  assert.equal(drawn, 1)
  assert.equal(decoder.resets, 0)
  assert.equal(requests, 0, 'returning to the map needs neither a decoder restart nor an extra keyframe')
  assert.equal(closed, 3)
})

function recoveringPlayer(t) {
  const saved = { VideoDecoder: global.VideoDecoder, EncodedVideoChunk: global.EncodedVideoChunk, window: global.window }
  t.after(() => Object.assign(global, saved))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const decoders = [], errors = []
  let requests = 0, drawn = 0, ready = 0
  global.window = { devicePixelRatio: 1 }
  global.VideoDecoder = class {
    state = 'unconfigured'; decodeQueueSize = 0; frames = []; resets = 0
    constructor(callbacks) { this.callbacks = callbacks; decoders.push(this) }
    configure(config) { this.config = config; this.state = 'configured' }
    reset() { this.resets++; this.state = 'unconfigured' }
    decode(chunk) { this.frames.push(chunk) }
    close() { this.state = 'closed' }
  }
  global.EncodedVideoChunk = class { constructor(value) { Object.assign(this, value) } }
  const canvas = { width: 480, height: 480, clientWidth: 480, clientHeight: 480,
    getContext: () => ({ drawImage() { drawn++ } }) }
  const player = new PlayPortVideo(canvas, () => ready++, error => errors.push(error), () => requests++)
  const config = { codec: 1, width: 512, height: 512, codecData: new Uint8Array(), streamType: 111 }
  const packet = keyframe => ({ keyframe, data: Uint8Array.from([0, 0, 0, 1, keyframe ? 0x65 : 0x41]) })
  player.configure(config)
  t.after(() => player.close())
  return { player, config, packet, canvas, decoders, errors,
    get requests() { return requests }, get drawn() { return drawn }, get ready() { return ready } }
}

test('a fatal decoder failure rebuilds only the player and resumes after an IDR', t => {
  const f = recoveringPlayer(t)
  const old = f.decoders[0]
  old.state = 'closed'
  old.callbacks.error(new Error('platform decoder failed'))
  for (let i = 0; i < 500; i++) { f.player.configure(f.config); f.player.push(f.packet(false)) }
  assert.equal(f.decoders.length, 1, 'duplicate headers cannot create a recovery storm')
  assert.equal(f.requests, 0, 'do not request an IDR until the replacement decoder is ready')
  assert.equal(f.canvas.width, 480, 'recovery must preserve the last rendered bitmap')
  assert.equal(f.canvas.height, 480)
  t.mock.timers.tick(250)
  assert.equal(f.decoders.length, 2)
  assert.equal(f.decoders[1].config.hardwareAcceleration, 'prefer-software')
  assert.equal(f.requests, 1)
  f.player.push(f.packet(false))
  assert.equal(f.decoders[1].frames.length, 0)
  f.player.push(f.packet(true))
  const timestamp = f.decoders[1].frames.at(-1).timestamp
  f.decoders[1].callbacks.output({ timestamp, displayWidth: 512, displayHeight: 512, close() {} })
  assert.equal(f.drawn, 1)
  assert.equal(f.ready, 1)
  const stale = { timestamp: 0, closeCalls: 0, close() { this.closeCalls++ } }
  old.callbacks.output(stale)
  assert.equal(stale.closeCalls, 1)
  assert.equal(f.drawn, 1, 'callbacks from a replaced decoder cannot paint over the live map')
})

test('synchronous decode errors reset references with bounded recovery instead of flooding requests', t => {
  const f = recoveringPlayer(t)
  f.decoders[0].decode = () => { throw new Error('key frame required') }
  f.player.push(f.packet(true))
  for (let i = 0; i < 200; i++) { f.player.configure(f.config); f.player.push(f.packet(true)) }
  assert.equal(f.decoders.length, 1)
  assert.equal(f.requests, 0)
  t.mock.timers.tick(250)
  assert.equal(f.decoders.length, 2)
  assert.equal(f.requests, 1)
  assert.equal(f.decoders[1].config.hardwareAcceleration, 'prefer-hardware',
    'a missing reference alone is not evidence of a hardware-decoder failure')
  f.player.push(f.packet(true))
  assert.equal(f.decoders[1].frames.length, 1)
})

test('closing a failed player cancels retries and ignores late decoder callbacks', t => {
  const f = recoveringPlayer(t)
  const old = f.decoders[0]
  old.callbacks.error(new Error('decoder reclaimed'))
  f.player.close()
  old.callbacks.error(new Error('late decoder error'))
  t.mock.timers.tick(10000)
  assert.equal(f.decoders.length, 1)
  assert.equal(f.requests, 0)
})
