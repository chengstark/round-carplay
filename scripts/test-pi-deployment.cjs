// Exercise the packaged backend without node_modules or any attached hardware.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, statSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { io } = require('socket.io-client')
const { WebSocket, WebSocketServer } = require('ws')

test('Pi package owns the complete first-pair and reconnect Bluetooth flow', () => {
  const bridgePath = path.resolve('deploy/pi/experiments/native-inbound/bridge.rs')
  const bridge = readFileSync(bridgePath, 'utf8')
  const launcher = readFileSync('deploy/pi/launch.py', 'utf8')
  const installer = readFileSync('deploy/pi/install.sh', 'utf8')
  const diagnostics = readFileSync('deploy/pi/diagnose-connection.py', 'utf8')
  const packageScript = readFileSync('scripts/package-pi.mjs', 'utf8')
  const supervisorPatch = readFileSync(
    'deploy/pi/playport-patches/0001-persistent-bluetooth-bootstrap.patch',
    'utf8',
  )

  assert.match(launcher, /playport\/linux\/bt-bridge\/bt-bridge/)
  assert.match(installer, /python3-dbus python3-gi/)
  assert.match(launcher, /subprocess.Popen.*phone.py/)
  assert.match(installer, /diagnose-connection\.py/)
  assert.match(bridge, /00000000_deca_fade_deca_deafdecacafe/)
  assert.match(bridge, /decacaff/)
  assert.match(bridge, /Role::Client/)
  assert.match(bridge, /device.connect_profile/)
  assert.match(diagnostics, /iAP transport/)
  assert.match(diagnostics, /Wi-Fi handoff/)
  assert.match(diagnostics, /127\.0\.0\.1:8080\/api\/status/)
  assert.match(diagnostics, /get\('sessionActive'\) is True/)
  assert.match(packageScript, /deploy\/pi\/playport-patches/)
  assert.match(packageScript, /deploy\/pi\/experiments\/native-inbound/)
  assert.match(readFileSync('.github/workflows/pi-v3.yml', 'utf8'), /native-inbound\/\{bridge,pairing,main,cli\}\.rs/)
  assert.match(supervisorPatch, /return !bootstrapRunning \|\| sessionEndedSinceBootstrap/)
  assert.doesNotMatch(supervisorPatch, /^\+.*elapsedMillis >= 90_000L/m)
})

async function freePort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

test('standalone Pi backend: current UI/settings, authenticated PlayPort bridge, no legacy runtime', { timeout: 30_000 }, async t => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'round-pi-test-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const backend = path.join(temporary, 'backend.cjs')
  execFileSync(path.resolve('node_modules/.bin/esbuild'), ['src/backend/index.ts', '--bundle', '--platform=node',
    '--format=cjs', '--target=node20', '--external:bufferutil', '--external:utf-8-validate', `--outfile=${backend}`])
  const code = readFileSync(backend, 'utf8')
  assert.doesNotMatch(code, /require\(["'](?:usb|electron)["']\)/)
  assert.doesNotMatch(code, /disableLocalBluetooth|rfkill|AutoStartIfNeeded/)
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(() => { for (const c of upstream.clients) c.terminate(); upstream.close() })
  await new Promise(resolve => upstream.once('listening', resolve))
  const token = 'test-private-token'
  let authenticated = false
  upstream.on('connection', (socket, request) => {
    authenticated = request.url === '/ws?token=' + token
    socket.send(JSON.stringify({ type: 'status', sessionActive: true }))
    socket.on('message', (data, binary) => socket.send(data, { binary }))
  })
  const ui = path.join(temporary, 'ui')
  mkdirSync(ui)
  const dashboard = '<html><head><title>current-round-dashboard</title></head><body><div id="root"></div></body></html>'
  writeFileSync(path.join(ui, 'index.html'), dashboard)
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const cursorRefresh = path.join(temporary, 'cursor-refresh')
  writeFileSync(cursorRefresh, '')
  const child = spawn(process.execPath, [backend], { cwd: temporary, env: {
    ...process.env, HOME: temporary, ROUND_CARPLAY_PORT: String(port), ROUND_CARPLAY_DEPLOYMENT: 'playport-pi',
    ROUND_CARPLAY_DATA_DIR: path.join(temporary, 'data'), ROUND_CARPLAY_UI_DIR: ui,
    PLAYPORT_WS_URL: `ws://127.0.0.1:${upstream.address().port}/ws?token=${token}`,
    ROUND_CARPLAY_CURSOR_REFRESH_PATH: cursorRefresh,
    ROUND_CARPLAY_INTERNET_MODE_FILE: path.join(temporary, 'internet-mode')
  }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', d => { output += d })
  child.stderr.on('data', d => { output += d })
  t.after(async () => {
    if (child.exitCode !== null) return
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
  })
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(base + '/health')).ok) break } catch {}
    if (attempt > 100 || child.exitCode !== null) assert.fail('Backend failed to start: ' + output)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const health = await (await fetch(base + '/health')).json()
  assert.equal(health.runtime, 'browser')
  assert.equal(health.playportConfigured, true)
  const heartbeat = base + '/api/kiosk-heartbeat'
  const pulse = (origin, marker) => fetch(heartbeat, {
    method: 'POST', headers: { Origin: origin, 'X-Kiosk-Control': marker }
  })
  assert.equal((await pulse('https://untrusted.example', '1')).status, 403)
  assert.equal((await pulse(base, '0')).status, 403)
  assert.equal((await (await fetch(heartbeat)).json()).ageMs, null)
  assert.equal((await pulse(base, '1')).status, 204)
  const age = (await (await fetch(heartbeat)).json()).ageMs
  assert.ok(Number.isFinite(age) && age >= 0 && age < 5000)
  const page = await (await fetch(base)).text()
  assert.match(page, /id="kiosk-recovery" hidden/)
  assert.match(page, /kiosk-render-failed/)
  assert.equal((await fetch(base + '/assets/missing.js')).status, 404)
  rmSync(path.join(ui, 'index.html'))
  const missing = await fetch(base)
  assert.equal(missing.status, 503)
  const fallback = await missing.text()
  assert.match(fallback, /Restoring dashboard/)
  assert.doesNotMatch(fallback, /UI bundle is not installed|id="root"><\/div>/)
  writeFileSync(path.join(ui, 'index.html'), dashboard)
  const control = (action, origin = base, header = '1') => fetch(base + '/api/kiosk-control?action=' + action, {
    method: 'POST', headers: { Origin: origin, 'X-Kiosk-Control': header }
  })
  assert.equal((await control('status', 'https://untrusted.example')).status, 403)
  assert.equal((await control('status', base, '0')).status, 403)
  assert.equal((await control('bad-action')).status, 400)
  assert.equal((await fetch(base + '/api/kiosk-control?action=status')).status, 403)
  const directStatus = await control('status')
  assert.equal(directStatus.status, 200)
  assert.equal(typeof (await directStatus.json()).available, 'boolean')
  assert.equal((await fetch(base + '/api/developer/pointer-refresh', { method: 'POST', headers: { Origin: 'https://untrusted.example' } })).status, 403)
  assert.equal((await fetch(base + '/api/developer/pointer-refresh', { method: 'POST', headers: { Origin: base } })).status, 204)
  assert.match(readFileSync(cursorRefresh, 'utf8'), /^\d+$/)
  assert.ok(!JSON.stringify(health).includes(token))
  assert.match(await (await fetch(base)).text(), /current-round-dashboard/)
  const phoneState = path.join(temporary, '.local/share/round-carplay-pi/state')
  mkdirSync(phoneState, { recursive: true })
  const marker = path.join(phoneState, 'phone-pair-request')
  const publishPhone = status => writeFileSync(path.join(phoneState, 'phone.json'), JSON.stringify(status))
  const phone = async (method = 'GET') => {
    const result = await fetch(base + '/api/phone', { method, headers: { Origin: base } })
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('cache-control'), 'no-store')
    return result.json()
  }
  publishPhone({ state: 'pairing', message: 'Approve on phone', code: '001234' })
  assert.equal((await phone()).code, '001234')
  assert.equal((await fetch(base + '/api/phone', { method: 'POST', headers: { Origin: 'https://untrusted.example' } })).status, 403)
  assert.equal((await phone('POST')).code, '001234')
  assert.equal(existsSync(marker), false, 'Do not queue a second pairing while active')
  for (const state of ['idle', 'enrolling']) {
    publishPhone({ state, message: 'Pair iPhone' })
    assert.equal((await phone()).state, state)
    assert.equal((await phone('POST')).state, 'pairing')
    assert.ok(statSync(marker).isFile())
    assert.equal((await phone()).state, 'pairing')
    rmSync(marker)
  }

  publishPhone({ state: 'paired', connected: false, message: 'Waiting for CarPlay.' })
  const queued = await phone('POST')
  assert.equal(queued.state, 'connecting', 'Acknowledge Connect before the worker wakes up')
  assert.equal(statSync(marker).mode & 0o777, 0o600)
  writeFileSync(marker, 'pending')
  assert.deepEqual(await phone(), queued, 'A poll must not revert to Connect while the marker exists')
  assert.deepEqual(await phone('POST'), queued)
  assert.equal(readFileSync(marker, 'utf8'), 'pending', 'Repeated taps do not replace the pending marker')

  const progress = { state: 'connecting', message: 'Waiting for the iPhone to join the hotspot…' }
  publishPhone(progress)
  assert.deepEqual(await phone(), progress, 'Show worker progress even before marker cleanup')
  rmSync(marker)
  assert.deepEqual(await phone('POST'), progress)
  assert.equal(existsSync(marker), false, 'Do not queue another operation while connecting')
  const timeout = { state: 'paired', connected: false, message: 'Still waiting. CarPlay will retry automatically.' }
  publishPhone(timeout)
  assert.deepEqual(await phone(), timeout)
  assert.equal(existsSync(marker), false, 'Polling a timed-out attempt must not queue another request')
  assert.equal((await phone('POST')).state, 'connecting', 'Allow a new tap after timeout')
  rmSync(marker)
  const connected = { state: 'paired', connected: true, message: 'CarPlay connected.' }
  publishPhone(connected)
  assert.deepEqual(await phone('POST'), connected)
  assert.equal(existsSync(marker), false, 'Ignore Connect when CarPlay is already live')
  writeFileSync(path.join(temporary, 'internet-mode'), '')
  assert.equal((await (await fetch(base + '/api/phone')).json()).state, 'paused', 'Internet mode must not expose stale connected state')
  assert.equal((await fetch(base + '/api/phone', { method: 'POST', headers: { Origin: base } })).status, 409)
  assert.equal(existsSync(marker), false)
  rmSync(path.join(temporary, 'internet-mode'))
  const socket = io(base, { transports: ['websocket'], extraHeaders: { Origin: base } })
  t.after(() => socket.disconnect())
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject) })
  const rpc = (method, ...args) => new Promise(resolve => socket.emit('rpc', { method, args }, resolve))
  const settings = await rpc('settings.get')
  assert.equal(settings.ok, true)
  const wifiMode = await rpc('network.getWifiMode')
  assert.equal(wifiMode.ok, true)
  assert.equal(typeof wifiMode.value.available, 'boolean')
  const invalidMode = await rpc('network.setWifiMode', 'invalid-mode')
  assert.equal(invalidMode.ok, false)
  assert.match(invalidMode.error, /Choose CarPlay or Internet mode/)
  assert.equal(settings.value.bigmapDefaultMode, true, 'existing installations retain the big-map dashboard by default')
  const normalMode = await rpc('settings.save', { ...settings.value, bigmapDefaultMode: false })
  assert.equal(normalMode.value.bigmapDefaultMode, false)
  assert.equal(JSON.parse(readFileSync(path.join(temporary, 'data/config.json'))).bigmapDefaultMode, false)
  assert.equal((await rpc('settings.get')).value.bigmapDefaultMode, false)
  const neutral = { brightness: 100, contrast: 100, saturation: 100 }
  assert.deepEqual(settings.value.cameraPicture, neutral, 'existing cameras start unfiltered')
  const picture = { brightness: 125, contrast: 80, saturation: 0 }
  assert.deepEqual(settings.value.cameraGuides, { width: 64, angle: 41.5 })
  const guides = { width: 72, angle: 0 }
  const adjusted = await rpc('settings.save', {
    ...normalMode.value, cameraVerticalFlip: true, cameraPicture: picture, cameraGuides: guides
  })
  assert.equal(adjusted.ok, true)
  const savedCamera = JSON.parse(readFileSync(path.join(temporary, 'data/config.json')))
  assert.deepEqual(savedCamera.cameraPicture, picture)
  assert.deepEqual(savedCamera.cameraGuides, guides)
  assert.equal(savedCamera.cameraVerticalFlip, true)
  assert.equal(savedCamera.bigmapDefaultMode, false)
  const bounded = await rpc('settings.save', {
    ...adjusted.value, cameraPicture: { brightness: -10, contrast: 'bad', saturation: 300 }
  })
  assert.deepEqual(bounded.value.cameraPicture, { brightness: 50, contrast: 100, saturation: 200 })
  assert.deepEqual(bounded.value.cameraGuides, guides)
  assert.equal((await rpc('settings.save', { ...settings.value, backgroundColor: '#123456' })).ok, true)
  assert.deepEqual((await rpc('settings.get')).value.cameraPicture, neutral)
  assert.equal(JSON.parse(readFileSync(path.join(temporary, 'data/config.json'))).backgroundColor, '#123456')
  for (const method of ['carplay.start', 'usb.forceReset', 'bluetooth.connect', 'runtime.switchTo']) {
    assert.equal((await rpc(method)).ok, false, method + ' must not invoke an obsolete runtime')
  }
  const update = await rpc('update.start')
  assert.equal(update.value.state, 'error')
  assert.match(update.value.message, /update feed/)
  const bridge = new WebSocket(`ws://127.0.0.1:${port}/playport`, { origin: base })
  t.after(() => bridge.terminate())
  await new Promise((resolve, reject) => {
    const onStatus = (data, binary) => {
      if (!binary && JSON.parse(data.toString()).type === 'status') {
        bridge.off('message', onStatus)
        resolve()
      }
    }
    bridge.on('message', onStatus)
    bridge.once('error', reject)
  })
  assert.equal(authenticated, true)
  const reply = new Promise(resolve => bridge.once('message', (data, binary) => resolve({ data, binary })))
  bridge.send(Buffer.from([0, 1, 2, 255]))
  const echoed = await reply
  assert.equal(echoed.binary, true)
  assert.deepEqual(echoed.data, Buffer.from([0, 1, 2, 255]))
  const forbidden = new WebSocket(`ws://127.0.0.1:${port}/playport`, { origin: 'https://untrusted.example' })
  const status = await new Promise(resolve => {
    forbidden.on('unexpected-response', (_request, response) => { response.resume(); forbidden.terminate(); resolve(response.statusCode) })
    forbidden.on('error', () => {})
  })
  assert.equal(status, 403)
})
