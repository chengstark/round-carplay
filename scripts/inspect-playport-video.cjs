// Local PlayPort video metadata audit. No playback, raw dumps or client commands.
'use strict'
const fs = require('node:fs')
const startCode = Buffer.from([0,0,1])
const count = (map, key) => { map[key] = (map[key] || 0) + 1 }
function stats() {
  return { frames:0, keys:0, nals:{}, sei:{}, malformed:0, unframed:0, noCodec:0 }
}
// H.264 D.1 / H.265 D.2. Unescape the entire SEI before consuming payloadSize.
function sei(nal, result) {
  const rbsp = Buffer.allocUnsafe(nal.length)
  let end=0
  for (let i=0; i<nal.length; i++) {
    if (i>=2 && nal[i]===3 && !nal[i-1] && !nal[i-2] && nal[i+1]<=3) continue
    rbsp[end++]=nal[i]
  }
  let pos=0
  function number() {
    let total=0
    while (pos<end && rbsp[pos]===255) { pos++; total+=255 }
    return pos<end ? total+rbsp[pos++] : NaN
  }
  while (pos<end) {
    if (pos===end-1 && rbsp[pos]===128) return
    const type=number(), length=number()
    if (!Number.isFinite(length) || pos+length>end) { result.malformed++; return }
    const key = type <= 255 ? type : 'extended'
    const entry=result.sei[key] ??= { n:0, min:length, max:length, hints:{} }
    entry.n++; entry.min=Math.min(entry.min,length); entry.max=Math.max(entry.max,length)
    if (type===4 || type===5 || type>=200) {
      // Only aggregate fixed keyword hits. Never write user data, strings or identifiers.
      const text=rbsp.toString('latin1',pos,Math.min(pos+length,pos+65536)).replace(/\0/g,'').toLowerCase()
      for (const label of ['speed','velocity','mph','km/h','kph','gps','location','gprmc','gnrmc','x264','x265','bplist']) {
        if (text.includes(label)) count(entry.hints,label)
      }
    }
    pos+=length
  }
  result.malformed++ // missing rbsp_trailing_bits
}
function scan(frame, codec, keyframe, result) {
  result.frames++
  if (keyframe) result.keys++
  if (codec!==1 && codec!==2) { result.noCodec++; return }
  let start=frame.indexOf(startCode)
  if (start<0 || (start>0 && (start!==1 || frame[0]!==0))) { result.unframed++; return }
  const hevc=codec===2
  while (start>=0) {
    const from=start+3
    start=frame.indexOf(startCode,from)
    let end=start<0 ? frame.length : start
    while (end>from && !frame[end-1]) end--
    if (end-from<codec || frame[from]&128) { result.malformed++; continue }
    const type=hevc ? (frame[from]>>1)&63 : frame[from]&31
    count(result.nals,type)
    if (hevc ? type===39 || type===40 : type===6) sei(frame.subarray(from+codec,end),result)
  }
}
function audit() {
  const report={ connections:0, errors:0, controls:0, config:{}, samples:{} }
  const codecs=new Map()
  let google=false
  function reset() { google=false; codecs.clear() }
  function input(buf,binary) {
    if (!binary) {
      const m=JSON.parse(buf.toString())
      report.controls++
      if (m.type==='session' && !m.sessionActive) reset()
      const nav=m.vehicle?.navigation
      if (nav) google=!!nav.active && /google.*maps|maps.*google/i.test(nav.sourceName||'')
      return
    }
    if (buf.length<2) return
    const id=buf[1]
    if (buf[0]===1 && buf.length>=11) {
      const codec=buf[2]
      // Host occasionally sends an empty bootstrap configuration before the real avcC.
      if (buf.length>12) codecs.set(id,codec)
      count(report.config,[id,codec,buf.readUInt32LE(3),buf.readUInt32LE(7),buf.length-11].join('/'))
    } else if (buf[0]===2 && buf.length>=11) {
      const codec=codecs.get(id)
      const key=[id,codec||0,google?'google':'other'].join('/')
      scan(buf.subarray(11),codec,buf[2]&1,report.samples[key] ??= stats())
    }
  }
  return {report,input,reset}
}
module.exports={stats,scan,audit}
if(require.main===module) {
  const ws=require('ws')
  const a=audit(), start=Date.now()
  let socket, seen=false, firstFrame=0
  function save(state) {
    fs.writeFileSync('counts.tmp',JSON.stringify({state,seconds:Math.round((Date.now()-start)/1000),...a.report})+'\n',{mode:0o600})
    fs.renameSync('counts.tmp','counts.json')
  }
  function finish(state) {
    save(state)
    process.exit(0)
  }
  function tick() {
    const now=Date.now()
    const internet=fs.existsSync('/etc/round-carplay/internet-mode')
    if (internet && seen) finish('returned-to-internet')
    if (now-start>=45*60000 || (firstFrame && now-firstFrame>12*60000)) finish('expired')
    save(internet?'armed':'sampling')
    if (internet || socket) return
    seen=true
    socket=new ws('ws://127.0.0.1:4000/playport?client=metadata-audit',{perMessageDeflate:false,handshakeTimeout:3500,maxPayload:8*1024*1024})
    socket.on('open',()=>{a.report.connections++})
    socket.on('message',(buf,binary)=>{
      if (binary && buf[0]===2 && !firstFrame) firstFrame=Date.now()
      try {a.input(buf,binary)} catch {a.report.errors++}
    })
    socket.on('error',()=>{a.report.errors++})
    socket.on('close',()=>{a.reset();socket=null})
  }
  process.on('SIGTERM',()=>finish('stopped'))
  setInterval(tick,3000)
  tick()
}
