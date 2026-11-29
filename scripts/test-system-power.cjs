const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const filename = path.resolve(__dirname, '../src/main/update/SystemUpdateService.ts')
const loaded = new Module(filename, module)
loaded.filename = filename; loaded.paths = module.paths
loaded._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, filename)
const { requestSystemPower, runPowerCommand } = loaded.exports

test('kiosk reboot bypasses interactive authorization and submits one authorized request', { timeout: 1000 }, async () => {
  const calls = []
  const result = await requestSystemPower('reboot', 'Reboot', {
    platform: 'linux', piDeployment: true,
    command: async (command, args) => {
      calls.push([command, args])
      if (command !== 'sudo') return new Promise(() => {}) // hidden authorization dialog
    }
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [['sudo', ['-n', '/usr/bin/systemctl', 'reboot']]])
})

test('rejected authorization reports failure without waiting for a password or retrying reboot', async () => {
  let calls = 0
  const result = await requestSystemPower('reboot', 'Reboot', {
    platform: 'linux', piDeployment: true,
    command: async () => { calls++; throw Error('password is required') }
  })
  assert.equal(result.ok, false)
  assert.match(result.message, /password is required/)
  assert.equal(calls, 1)
})

test('an actual hung child command is terminated within the power-command deadline', { timeout: 3000 }, async () => {
  const started = Date.now()
  await assert.rejects(runPowerCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], 100), error => error.killed === true)
  assert.ok(Date.now() - started < 2000)
})

test('non-Linux power requests never execute an operating system command', async () => {
  const result = await requestSystemPower('poweroff', 'Power off', {
    platform: 'darwin', command: async () => assert.fail('must not run')
  })
  assert.equal(result.ok, false)
})
