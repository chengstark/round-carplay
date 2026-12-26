const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
function load(relative) {
  const filename = path.resolve(__dirname, relative)
  const m = new Module(filename, module)
  m.filename = filename; m.paths = module.paths
  m._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, filename)
  return m.exports
}
const { parseSpeedTiles, StableSpeedReading, EMPTY_SPEED } = load('../src/shared/speedOcr.ts')
const { findSpeedBoxes } = load('../src/shared/speedBox.ts')
const { readSpeedPanel } = load('../src/shared/speedDigits.ts')
const word = (text, x, confidence = .96) => ({ text, x, y: .3, width: .1, height: .4, confidence })

test('reads limit and current speed as different fields; dash remains unavailable', () => {
  assert.deepEqual(parseSpeedTiles([word('35', .1), word('--', .45), word('mph', .78)], true), {limit:35,current:null,unit:'mph'})
  assert.deepEqual(parseSpeedTiles([word('35', .1), word('28', .45), word('mph', .78)], true), {limit:35,current:28,unit:'mph'})
  assert.deepEqual(parseSpeedTiles([word('0', .45), word('km/h', .78)], false), {limit:null,current:0,unit:'km/h'})
})
test('rejects ambiguous, low-confidence, unitless or implausible reads', () => {
  assert.deepEqual(parseSpeedTiles([word('35', .1)], true), EMPTY_SPEED)
  assert.equal(parseSpeedTiles([word('35', .1, .3), word('mph', .78)], true).limit, null)
  assert.equal(parseSpeedTiles([word('35', .1), word('mph', .78)], false).limit, null)
  assert.equal(parseSpeedTiles([word('35', .1), word('55', .2), word('mph', .78)], true).limit, null)
  assert.equal(parseSpeedTiles([word('350', .1), word('mph', .78)], true).limit, null)
  assert.deepEqual(parseSpeedTiles([word('35', .1), word('mph', .78), word('kph', .8)], true), EMPTY_SPEED)
})
test('requires repeated reads and clears a changed or missing limit immediately', () => {
  const gate = new StableSpeedReading(), limit = {limit:35,current:null,unit:'mph'}
  assert.equal(gate.accept(limit).limit, null)
  assert.equal(gate.accept(limit).limit, 35)
  assert.equal(gate.accept({...limit,limit:25}).limit, null)
  assert.equal(gate.accept({...limit,limit:25}).limit, 25)
  assert.equal(gate.accept(EMPTY_SPEED).limit, null)
  assert.equal(gate.accept(limit).limit, null)
  gate.accept(limit); gate.reset()
  assert.equal(gate.accept(limit).limit, null)
})
test('finds neutral sign backgrounds, ignores colored map labels and circular controls', () => {
  function image() { const data = new Uint8ClampedArray(200 * 240 * 4); for(let i=0;i<data.length;i+=4)data.set([30,100,140,255],i);return {width:200,height:240,data} }
  function fill(im,x,y,w,h,color) {for(let yy=y;yy<y+h;yy++)for(let xx=x;xx<x+w;xx++)im.data.set([...color,255],(yy*im.width+xx)*4)}
  const colored=image(); fill(colored,55,60,50,65,[70,210,240])
  assert.equal(findSpeedBoxes(colored).length,0)
  const sign=image(); fill(sign,55,60,50,65,[235,235,230]); fill(sign,70,80,15,25,[20,20,20])
  const [found]=findSpeedBoxes(sign)
  assert.ok(found?.limit)
  assert.ok(found.current.x>found.limit.x)
  const dark=image(); fill(dark,145,60,35,60,[15,15,18])
  assert.equal(findSpeedBoxes(dark)[0]?.limit,null)
  const square=image(); fill(square,145,60,35,35,[15,15,18])
  assert.equal(findSpeedBoxes(square).length,0)
})

test('confirms changing speeds independently of the limit, without holding the old number', () => {
  const gate = new StableSpeedReading()
  let t = 0
  const read = (current, limit = null, unit = 'mph') => gate.accept({current, limit, unit}, t += 1000)
  assert.equal(read(27).current, null)
  assert.deepEqual(read(28), { current: 28, limit: null, unit: 'mph' })
  assert.deepEqual(read(29, 35), { current: 29, limit: null, unit: 'mph' })
  assert.deepEqual(read(31, 35), { current: 31, limit: 35, unit: 'mph' })
  assert.deepEqual(read(null, 35), { current: null, limit: 35, unit: 'mph' })
  assert.equal(read(32).current, null)
  assert.equal(read(92).current, null, 'reject an implausible jump')
  assert.equal(read(34).current, null)
  assert.equal(read(36).current, 36)
  assert.equal(read(37, null, 'km/h').current, null)
  assert.equal(read(40, null, 'km/h').current, 40)
  t += 3000
  assert.equal(read(40, null, 'km/h').current, null, 'do not confirm stale samples')
  gate.reset()
  assert.equal(read(0).current, null)
  assert.equal(read(0).current, 0)
})
test('rejects split digits, tile overlap and uncertain units independently of a good sign', () => {
  const parse = (...tokens) => parseSpeedTiles([word('35', .1), ...tokens, word('mph', .78)], true)
  assert.equal(parse(word('3', .34),word('8', .5, .2)).current,null)
  assert.equal(parse(word('38', .32)).current,null)
  assert.equal(parse(word('00', .45)).current,null)
  assert.equal(parse(word('38', .45)).current,38)
  assert.deepEqual(parseSpeedTiles([word('32',.45),word('mph',.78,.3)],false), EMPTY_SPEED)
})

// Small antialiased masks rendered independently of the reader's templates.
const ink = {
  mph: '..............#..../..............#..../#+####+.####..####./#++#o##.##.#+.#+.#o/#.o#.+#.#+.##.#o.#o/#.o#.+#.##.#+.#..#o/#.o#.+#.####..#..#o/........#+........./........#o.........',
  kph: '++.........#o.../##.........#+.../##o#oo###+.####./###+.+#++#.##.#+/###+.+#..#o#+.##/##+#.+#o+#.#+.##/##.##+###+.#+.##/.....+#........./.....o#.........',
  mi: '#######.+#/##o##o#.##/#+.#o.#.##/#o.#o.#.##/#o.#o.#.##',
  '--': 'o####.####./+####.####o/o####.####o',
  0: '..####../.######./o##.+##./###..##+/###..##+/##+..###/##+..###/###..##+/###..##+/+##.o##./.######./..####..',
  28: '..####+....####+./.#######..+#####+/.##+.###..##+.###/.##..o##..##o.+##/.....###..######+/....o##+...#####./...o###...#######/..o###....##..+##/..###....o##...##/.###+....o##o.+##/.#######..#######/+#######...#####.',
  35: '..####o....######./.######o...######./.##+.###..+##++++./.o+..###..###...../....###o..######../...+###...#######./...o####..+#o.+##o/.....+##.......##+/.++..o##o.oo...##+/o##o.###..##+.+##./.#######..#######./..####+....#####..'
}

function speedImage(current, unit = ink.mph, limit = ink[35], unitOffset = 0) {
  const width = 120, height = 139
  const data = new Uint8ClampedArray(width * height * 4)
  const put = (x,y,v) => data.set([v,v,v,255],(y*width+x)*4)
  for (let i = 0; i < data.length; i+=4) data.set([30,100,140,255], i)
  for (let y = 51; y < 83; y++) {
    for (let x = 45; x < 105; x++) put(x, y, x < 73 ? 244 : 12)
  }
  function draw(pattern,cx,cy,invert = false) {
    const rows = pattern.split('/')
    rows.forEach((line,y) => [...line].forEach((c,x) => {
      const v = {'.':12,o:113,'+':180,'#':244}[c]
      put(cx+x-Math.floor(line.length/2),cy+y-Math.floor(rows.length/2),invert?256-v:v)
    }))
  }
  draw(limit,59,67,true)
  draw(current,90,61)
  draw(unit,90,77 + unitOffset)
  return { width, height, data }
}

function speedCrop(...args) {
  const image = speedImage(...args)
  const match = readSpeedPanel(image,findSpeedBoxes(image))
  return typeof match === 'string' ? EMPTY_SPEED : match.reading
}

test('direct pixel matching separates the speed, road sign, unit, dashes and genuine zero', () => {
  assert.deepEqual(speedCrop(ink[28]), {current:28,limit:35,unit:'mph'})
  assert.deepEqual(speedCrop(ink['--']), {current:null,limit:35,unit:'mph'})
  assert.deepEqual(speedCrop(ink[0]), {current:0,limit:35,unit:'mph'})
  assert.deepEqual(speedCrop(ink[28],ink.kph,ink['--']), {current:28,limit:null,unit:'km/h'})
})

test('a larger pale map label cannot displace a verified speed panel', () => {
  const image = speedImage(ink[28])
  for (let y = 4; y < 32; y++) for (let x = 4; x < 32; x++) {
    image.data.set([240,240,240,255],(y*image.width+x)*4)
  }
  const boxes = findSpeedBoxes(image)
  assert.equal(boxes.length, 2)
  assert.deepEqual(readSpeedPanel(image,boxes), { index: 1, reading: {current:28,limit:35,unit:'mph'} })
})

test('two separate readable panels are ambiguous even if the numbers match', () => {
  const image = speedImage(ink[28])
  const row = image.width * 4
  image.data.copyWithin(4*row,51*row,83*row)
  assert.equal(readSpeedPanel(image,findSpeedBoxes(image)), 'ambiguous')
})

test('a softened zero cannot become an eight while the limit remains readable', () => {
  const image = speedImage(ink[0])
  for (let y = 52; y <= 68; y++) for (let x = 103; x >= 75; x--) {
    const i = (y*image.width+x)*4
    for (let c = i; c < i+3; c++) image.data[c] = (image.data[c]+image.data[c-4])/2
  }
  const { reading } = readSpeedPanel(image,findSpeedBoxes(image))
  assert.equal(reading.limit, 35)
  assert.ok(reading.current == null || reading.current === 0)
})

test('a shortened sign or shifted mph label must not turn mph into km/h', () => {
  for (const shift of [1,2,3]) {
    const lower = speedCrop(ink[28],ink.mph,ink[35],shift)
    assert.notEqual(lower.unit,'km/h')
    const image = speedImage(ink[28])
    for (let y = 83-shift; y < 83; y++) for (let x = 45; x < 73; x++) {
      image.data.set([30,100,140,255],(y*image.width+x)*4)
    }
    const match = readSpeedPanel(image,findSpeedBoxes(image))
    assert.notEqual(match.reading?.unit,'km/h')
  }
})

test('direct pixel matching rejects distance labels, missing units and ambiguous fragments', () => {
  assert.deepEqual(speedCrop(ink[28],ink.mi),EMPTY_SPEED)
  assert.deepEqual(speedCrop(ink[28],''),EMPTY_SPEED)
  assert.equal(speedCrop(ink[28],ink.mph,ink[0]).limit,null)
  const clipped = ink[0].split('/').map(row => row+'................').join('/')
  assert.equal(speedCrop(clipped).current,null)
  const fragment = ink[0].split('/').map(row => '#..'+row).join('/')
  assert.deepEqual(speedCrop(fragment),{current:null,limit:35,unit:'mph'})
})

// Exercise the actual renderer and its timers. Only the pixel source and clock are mocked.
const vm = require('node:vm')
const { buildSync } = require('esbuild')

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/renderer/src/playport/speedReader.ts')],
  format: 'cjs', bundle: true, write: false
}).outputFiles[0].text

function replay(tesseract = false) {
  let now = 0, image, current = null
  const sampled = [], captured = [], timers = new Set(), held = new Set()
  const context = {
    drawImage(frame) {
      assert.equal(frame.closed, false)
      sampled.push(now)
      captured.push(frame.at)
      image = frame.image
    },
    getImageData() {
      if (image === 'error') throw new Error('Canvas unavailable')
      const pixels = speedImage(ink[0])
      if (image !== 'panel') pixels.data.fill(0)
      return pixels
    }
  }
  const module = {}
  vm.runInNewContext(bundle, {
    module,
    performance: { now: () => now },
    document: { createElement: () => ({ getContext: () => context }) },
    window: {
      setTimeout(fn, delay) {
        const id = { fn, at: now + delay }
        timers.add(id)
        return id
      },
      clearTimeout(id) { timers.delete(id) }
    }
  })
  const reader = new module.exports.SpeedReader(value => { current = value.current }, tesseract)
  function step(ms, event = 'panel', stalled = false) {
    while (timers.size) {
      const next = [...timers].sort((a,b) => a.at-b.at)[0]
      if (next.at > ms) break
      timers.delete(next)
      now = stalled ? ms : next.at
      next.fn()
    }
    now = ms
    if (event === 'reset') reader.reset()
    else if (event !== 'wait') {
      const source = {
        displayWidth: 480, displayHeight: 480, image: event, at: now, closed: false,
        clone() {
          const copy = { ...this, close() { this.closed = true; held.delete(this) } }
          held.add(copy)
          return copy
        }
      }
      reader.frame(source)
      source.closed = true
      assert.ok(held.size <= 1)
    }
    return current
  }
  return { sampled, captured, step, held }
}

test('a new main stream samples immediately and requires two fresh readings', () => {
  const { sampled, step } = replay()
  assert.equal(step(0), null)
  assert.equal(step(250), 0)
  assert.equal(step(251, 'reset'), null)
  assert.equal(step(260), null)
  assert.equal(step(490), null)
  assert.equal(step(510,'wait'), 0)
  assert.deepEqual(sampled, [0, 250, 260, 510])
  assert.equal(step(2989, 'wait'), 0)
  assert.equal(step(2990, 'wait'), null, 'expiry is measured from frame arrival, not timer execution')
})

test('short main-screen bursts sample the newest frame once, even if video then stops', () => {
  const { sampled, captured, step, held } = replay()
  for (const [start, length] of [[0,8],[500,7],[1000,7],[1500,7]]) {
    step(start, 'no-box')
    for (let i = 1; i < length; i++) step(start + i*30)
    assert.equal(held.size, 1)
    assert.equal(step(start+250,'wait'), null, 'one good sample cannot confirm itself')
    assert.equal(held.size, 0)
  }
  step(2400, 'wait')
  assert.deepEqual(sampled, [0,250,500,750,1000,1250,1500,1750])
  assert.deepEqual(captured, [0,210,500,680,1000,1180,1500,1680])
})

test('steady input stays at four reads per second and comparison mode never queues frames', () => {
  const live = replay(), comparison = replay(true)
  for (let ms = 0; ms < 1000; ms += 20) {
    live.step(ms)
    comparison.step(ms, 'no-box')
    assert.equal(comparison.held.size, 0)
  }
  live.step(1000,'wait')
  comparison.step(1000,'wait')
  assert.deepEqual(live.sampled, [0,250,500,750,1000])
  assert.deepEqual(live.captured, [0,240,480,740,980])
  assert.equal(live.held.size, 0)
  assert.deepEqual(comparison.sampled, [0])
})

test('reset and a delayed timer release retained frames without reviving old readings', () => {
  const { sampled, step, held } = replay()
  step(0)
  step(40)
  assert.equal(held.size, 1)
  step(50, 'reset')
  assert.equal(held.size, 0)
  assert.equal(step(60), null)
  assert.equal(step(250,'wait'), null)
  step(260)
  assert.equal(step(3000,'wait',true), null)
  assert.equal(held.size, 0)
  assert.deepEqual(sampled, [0,60])
  assert.equal(step(3001), null)
})

for (const failure of ['no-box', 'error']) {
  test(`${failure} clears the reading without removing the sampling limit`, () => {
    const { sampled, step } = replay()
    assert.equal(step(0), null)
    assert.equal(step(250), 0)
    assert.equal(step(500, failure), null)
    assert.equal(step(501), null)
    assert.equal(step(750,'wait'), null)
    assert.equal(step(1000), 0)
    assert.deepEqual(sampled, [0, 250, 500, 750, 1000])
  })
}
