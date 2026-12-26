const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const filename = path.resolve(__dirname, '../src/renderer/src/utils/cameraFrame.ts')
const loaded = new Module(filename, module)
loaded._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, filename)
const { cameraFrame } = loaded.exports

test('720p camera fits all four corners inside the 480px round bezel', () => {
  const { drawWidth, drawHeight, guideWidth, guideHeight } = cameraFrame(1280, 720, 480, 480, 0, true)
  assert.equal(Math.round(drawWidth), 414)
  assert.equal(Math.round(drawHeight), 233)
  assert.ok(Math.abs(drawWidth / drawHeight - 16 / 9) < 1e-9)
  assert.ok(Math.hypot(drawWidth, drawHeight) < 480)
  assert.equal(guideWidth, drawWidth)
  assert.equal(guideHeight, drawHeight)
})

test('round display respects native size and keeps guides in rotated frames', () => {
  for (const degrees of [0, 10, -35, 90, 180]) {
    const angle = degrees * Math.PI / 180
    const c = Math.abs(Math.cos(angle))
    const s = Math.abs(Math.sin(angle))
    const { drawWidth, drawHeight, guideWidth, guideHeight } = cameraFrame(320, 240, 480, 480, angle, true)
    assert.equal(drawWidth, 320)
    assert.equal(drawHeight, 240)
    assert.ok(guideWidth > 0 && guideHeight > 0)
    assert.ok(guideWidth * c + guideHeight * s <= drawWidth + 1e-9)
    assert.ok(guideHeight * c + guideWidth * s <= drawHeight + 1e-9)
  }
})

test('rectangular calibration preview fits without cropping', () => {
  const { drawWidth, drawHeight } = cameraFrame(640, 480, 480, 270, 0, false)
  assert.equal(drawWidth, 360)
  assert.equal(drawHeight, 270)
})
