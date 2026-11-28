const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
function load(name) {
  const filename = path.resolve(__dirname, `../src/renderer/src/playport/${name}.ts`)
  const loaded = new Module(filename, module)
  loaded.filename = filename; loaded.paths = module.paths
  loaded._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, filename)
  return loaded.exports
}
const { MapFeedAvailability } = load('mapFeed')
const { MapPinchGesture, MapDoubleTap } = load('mapGesture')

test('requires an active session and an actual decoded map before showing the control', () => {
  const changes = [], feed = new MapFeedAvailability(value => changes.push(value))
  feed.frame()
  feed.session(true)
  assert.deepEqual(changes, [])
  feed.frame()
  for (let i = 0; i < 100; i++) feed.frame()
  assert.deepEqual(changes, [true], 'frame callbacks should not repeatedly update React state')
})

test('disconnect hides the control and late frames cannot bring it back', () => {
  const changes = [], feed = new MapFeedAvailability(value => changes.push(value))
  feed.session(true); feed.frame(); feed.session(false); feed.frame()
  assert.deepEqual(changes, [true, false])
  feed.session(true)
  assert.deepEqual(changes, [true, false], 'reconnection must wait for a current map frame')
  feed.frame()
  assert.deepEqual(changes, [true, false, true])
})

test('stream suspension hides the control until the stream resumes with a frame', () => {
  const changes = [], feed = new MapFeedAvailability(value => changes.push(value))
  feed.session(true); feed.frame(); feed.stream(false); feed.frame(); feed.stream(true)
  assert.deepEqual(changes, [true, false])
  feed.frame()
  assert.deepEqual(changes, [true, false, true])
})

test('spread expands after both fingers lift; pinching inward no longer collapses', () => {
  const gesture = new MapPinchGesture()
  gesture.start(1, .4, .5, false); gesture.start(2, .6, .5, false)
  gesture.move(1, .3, .5); gesture.move(2, .7, .5)
  assert.equal(gesture.isMultitouch, true)
  assert.equal(gesture.end(1), null)
  assert.equal(gesture.isMultitouch, true, 'remaining finger must still be consumed')
  assert.equal(gesture.end(2), true)
  assert.equal(gesture.isMultitouch, false)
  assert.equal(gesture.end(2), null, 'only one transition per gesture')
  gesture.start(1, .3, .5, true); gesture.start(2, .7, .5, true)
  gesture.move(1, .4, .5); gesture.move(2, .6, .5)
  gesture.end(1)
  assert.equal(gesture.end(2), null)
})

test('two quick nearby taps collapse exactly once', () => {
  const tap = new MapDoubleTap()
  tap.start(1,.5,.5,0)
  assert.equal(tap.end(1,.5,.5,60), false)
  tap.start(2,.51,.5,170)
  assert.equal(tap.end(2,.51,.5,220), true)
  assert.equal(tap.end(2,.51,.5,230), false)
})

test('slow or distant taps, holds and cancelled or dragged input do not collapse', () => {
  for (const action of [
    t=>{t.start(2,.5,.5,500);return t.end(2,.5,.5,560)},
    t=>{t.start(2,.7,.5,150);return t.end(2,.7,.5,200)},
    t=>{t.start(2,.5,.5,100);return t.end(2,.5,.5,400)},
    t=>{t.reset();t.start(2,.5,.5,150);return t.end(2,.5,.5,200)},
    t=>{t.start(2,.5,.5,150);t.move(2,.6,.5);return t.end(2,.5,.5,200)}
  ]) {
    const tap = new MapDoubleTap()
    tap.start(1,.5,.5,0);tap.end(1,.5,.5,50)
    assert.equal(action(tap), false)
  }
})

test('single fingers, two-finger taps, translation and wrong-direction gestures do not switch modes', () => {
  const gesture = new MapPinchGesture()
  gesture.start(1, .4, .5, false); gesture.move(1, .1, .2)
  assert.equal(gesture.end(1), null)
  for (const [a, b, expanded] of [[.4,.6,false],[.5,.7,false],[.47,.53,false],[.3,.7,true]]) {
    gesture.start(1, .4, .5, expanded); gesture.start(2, .6, .5, expanded)
    gesture.move(1, a, .5); gesture.move(2, b, .5)
    gesture.end(1)
    assert.equal(gesture.end(2), null)
  }
})

test('third finger, pointer cancellation, reset and reversing the pinch cancel a transition', () => {
  for (const cancel of [g=>g.start(3,.5,.7,false),g=>g.end(1,true),g=>g.reset(),g=>{g.move(1,.4,.5);g.move(2,.6,.5)}]) {
    const gesture = new MapPinchGesture()
    gesture.start(1,.4,.5,false);gesture.start(2,.6,.5,false)
    gesture.move(1,.3,.5);gesture.move(2,.7,.5)
    cancel(gesture)
    assert.equal(gesture.end(1), null)
    assert.equal(gesture.end(2), null)
    assert.equal(gesture.end(3), null)
  }
})
