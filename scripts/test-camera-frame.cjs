const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
function load(relative) {
  const filename = path.resolve(__dirname, '../src', relative)
  const loaded = new Module(filename, module)
  loaded._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, filename)
  return loaded.exports
}
const { cameraFrame } = load('renderer/src/utils/cameraFrame.ts')
const { DEFAULT_GUIDES, GUIDE_ROWS, cameraGuides, guideGeometry } = load('shared/cameraGuides.ts')

test('existing cameras retain their guide shape and a zero angle gives parallel rails', () => {
  const defaults = guideGeometry(cameraGuides(), 16 / 9)
  assert.equal(defaults.left(880), 180)
  assert.ok(Math.abs(defaults.left(390) - 425) < 2)
  assert.deepEqual(cameraGuides({ width: NaN, angle: 'bad' }), DEFAULT_GUIDES)
  const parallel = guideGeometry(cameraGuides({ width: 52, angle: 0 }), 16 / 9)
  for (const y of GUIDE_ROWS) assert.equal(parallel.left(y), 240)
})

test('width is measured at the bottom and angle is relative to vertical on the actual image', () => {
  for (const aspect of [16 / 9, 4 / 3, 1, 9 / 16]) {
    for (const width of [-1, 28, 64, 94, 200]) {
      for (const angle of [-10, 0, 6, 27.5, 45, 90]) {
        const guides = cameraGuides({ width, angle })
        const geometry = guideGeometry(guides, aspect)
        assert.equal(1000 - 2 * geometry.left(880), 10 * guides.width)
        assert.ok(geometry.left(390) <= 460 && geometry.left(880) >= 30)
        for (let i = 1; i < GUIDE_ROWS.length; i++) {
          const a = GUIDE_ROWS[i - 1], b = GUIDE_ROWS[i]
          const radians = Math.atan((geometry.left(a) - geometry.left(b)) * aspect / (b - a))
          assert.ok(Math.abs(radians * 180 / Math.PI - geometry.angle) < 1e-8)
        }
      }
    }
  }
})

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
