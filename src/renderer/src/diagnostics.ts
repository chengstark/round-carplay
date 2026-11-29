type Event = { event: string; detail: unknown; wallMs: number; performanceMs: number; pageId: string; clientEventId: string }
export const diagnosticPageId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Date.now())
let active = false
let started = false
let queue: Event[] = []
let dropped = 0
let sequence = 0
let inFlight = 0
let retryAt = 0

export function trace(event: string, detail: unknown = {}): void {
  if (!active) return
  if (queue.length >= 1000) { dropped++; return }
  try { const text=JSON.stringify(detail); if(text.length>16000)detail={truncated:true,summary:text.slice(0,4000)} } catch { detail={invalidDetail:true} }
  queue.push({ event, detail, wallMs: Date.now(), performanceMs: performance.now(), pageId: diagnosticPageId, clientEventId: diagnosticPageId+':'+(++sequence) })
}

function flush(): void {
  if (!queue.length || inFlight >= 2 || Date.now() < retryAt) return
  const events = queue.splice(0, 128)
  inFlight++
  void fetch('/diagnostics', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ events }), keepalive: true }).then(response=>{if(!response.ok)throw Error('diagnostic upload failed')})
    .catch(() => { queue=events.concat(queue); if(queue.length>1000){dropped+=queue.length-1000;queue.length=1000}retryAt=Date.now()+500 })
    .finally(()=>{inFlight--})
}

function uiState(): unknown {
  const settings = document.querySelector('.round-settings h1')?.textContent || null
  const geometry = (selector: string) => {
    const e=document.querySelector(selector);if(!e)return null;const s=getComputedStyle(e),r=e.getBoundingClientRect()
    return {x:r.x,y:r.y,width:r.width,height:r.height,background:s.backgroundColor,color:s.color,
      visibility:s.visibility,display:s.display,scrollTop:e.scrollTop,scrollHeight:e.scrollHeight}
  }
  return { privateUi: Boolean(document.querySelector('input[type="password"],input[autocomplete="new-password"]')),
    screen: settings ? 'settings' : document.querySelector('.clock-overlay') ? 'clock' : document.querySelector('.camera-overlay') ? 'camera' : 'dashboard',
    settingsPage: settings, displayMode: document.querySelector('.round-dashboard')?.getAttribute('data-display-mode'),
    mapFeedAvailable: document.querySelector('.round-dashboard')?.getAttribute('data-map-feed-available'),
    hudVisible: Boolean(document.querySelector('.top-hud')), clockText: document.querySelector('.top-hud time')?.textContent,
    clockGeometry: geometry('.top-hud time'), menuGeometry: geometry('.settings-body'),
    connection: document.querySelector('.playport-connection strong')?.textContent,
    modeStatus: document.querySelector('.settings-mode-status')?.textContent,
    visible: document.visibilityState, focused: document.hasFocus(), viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    droppedEvents: dropped }
}

export function startDiagnostics(): void {
  if (started || typeof window === 'undefined') return
  started = true
  const poll = () => {
    void fetch('/api/recording').then(r => r.json()).then(status => {
      const wasActive = active; active = status.enabled === true
      if (active && !wasActive) trace('page.recording-start', { userAgent: navigator.userAgent, timeOrigin: performance.timeOrigin })
    }).catch(() => undefined)
  }
  poll(); window.setInterval(poll, 2000)
  window.setInterval(flush, 100)
  window.setInterval(() => trace('ui.state', uiState()), 1000)
  window.addEventListener('error', e => trace('page.error', { message: e.message, file: e.filename, line: e.lineno, stack: e.error?.stack }))
  window.addEventListener('unhandledrejection', e => trace('page.unhandled-rejection', { message: String(e.reason), stack: e.reason?.stack }))
  for (const name of ['visibilitychange', 'focus', 'blur', 'online', 'offline', 'pageshow', 'pagehide']) {
    window.addEventListener(name, () => { trace('page.' + name, uiState()); if (name === 'pagehide') flush() })
  }
  for (const name of ['pointerdown', 'pointerup', 'pointercancel', 'click']) {
    window.addEventListener(name, e => {
      if (!active) return
      const event = e as PointerEvent
      const element = e.target instanceof Element ? e.target : null
      const control = element?.closest('button,input,textarea,[role="switch"]')
      const privateInput = Boolean(control?.matches('input,textarea'))
      trace('input.' + name, { x: event.clientX, y: event.clientY, pointerId: event.pointerId, pointerType: event.pointerType,
        target: control?.tagName || element?.tagName, id: control?.id,
        label: privateInput ? '[private input]' : control?.getAttribute('aria-label') || control?.textContent?.slice(0, 120) })
    }, true)
  }
  for (const name of ['webglcontextlost', 'webglcontextrestored', 'contextlost', 'contextrestored']) {
    window.addEventListener(name, e => trace('canvas.' + name, { target: (e.target as Element)?.className }), true)
  }
  let pending: number | undefined
  new MutationObserver(() => {
    if (!active || pending !== undefined) return
    pending = window.setTimeout(() => { pending = undefined; trace('ui.state', uiState()) }, 50)
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['type', 'hidden', 'disabled', 'aria-pressed', 'data-display-mode', 'data-map-feed-available'] })
}
