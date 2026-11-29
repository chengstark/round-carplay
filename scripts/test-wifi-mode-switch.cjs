const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const filename = path.resolve(__dirname, '../src/renderer/src/wifiModeSwitch.ts')
const loaded = new Module(filename, module)
loaded.filename = filename; loaded.paths = module.paths
loaded._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, filename)
const { switchWifiModeConfirmed } = loaded.exports
const status = (mode, switching = false) => ({ available: true, connected: true, mode, switching })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('a lost mode acknowledgement recovers from confirmed state after socket reconnection', async () => {
  let reads = 0
  const result = await switchWifiModeConfirmed({
    setWifiMode: () => new Promise(() => {}),
    getWifiMode: async () => {
      if (++reads === 1) throw Error('socket reconnecting')
      return status('carplay', reads === 2)
    }
  }, 'carplay', { pollMs: 1, timeoutMs: 1000 })
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'carplay')
  assert.equal(reads, 3, 'the selected role must finish before controls unlock')
})

test('the previous active network never confirms a requested different role; retries are bounded', async () => {
  let reads = 0
  await assert.rejects(switchWifiModeConfirmed({
    setWifiMode: () => new Promise(() => {}),
    getWifiMode: async () => { reads++; return status('internet') }
  }, 'carplay', { pollMs: 1, timeoutMs: 25 }), /not confirmed/)
  const stoppedAt = reads
  await wait(15)
  assert.equal(reads, stoppedAt, 'timed-out switches must stop polling')
})

test('a failed switch reports the restored network instead of claiming success', async () => {
  const failure = { ...status('internet'), ok: false, message: 'Restored previous connection' }
  const result = await switchWifiModeConfirmed({
    setWifiMode: async () => failure,
    getWifiMode: async () => status('internet')
  }, 'carplay', { pollMs: 1, timeoutMs: 1000 })
  assert.deepEqual(result, failure)
})

test('a late acknowledgement timeout cannot overturn independently confirmed success', async () => {
  let rejectReply
  const result = await switchWifiModeConfirmed({
    setWifiMode: () => new Promise((_, reject) => { rejectReply = reject }),
    getWifiMode: async () => status('internet')
  }, 'internet', { pollMs: 1, timeoutMs: 1000 })
  rejectReply(Error('original acknowledgement timed out'))
  await wait(1)
  assert.equal(result.ok, true)
  assert.match(result.message, /CarPlay is paused/)
})
