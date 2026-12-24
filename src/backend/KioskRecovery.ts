// Served inline by the Pi backend so recovery needs neither React nor any UI assets.
const head = `<style id="pi-hide-cursor">html,body,body *,body *::before,body *::after{cursor:none!important}</style>
<style>
  html,body { background:#000 }
  #kiosk-recovery {
    position:fixed; inset:0; z-index:2147483647; display:grid; justify-items:center;
    align-content:center; gap:4vmin; color:#f5f6f2; background:#000;
    font:600 5.2vmin/1.15 system-ui,sans-serif; text-align:center; touch-action:manipulation;
  }
  #kiosk-recovery[hidden] { display:none }
  #kiosk-recovery svg { width:15vmin; height:15vmin; color:#d9f58f }
  #kiosk-recovery button {
    border:1px solid #68725c; border-radius:99px; background:#151b12; color:#d9f58f;
    min-height:11vmin; padding:2vmin 7vmin; font:600 4vmin system-ui,sans-serif;
  }
  #kiosk-recovery button:active { background:#303b25 }
  #kiosk-recovery button:disabled { opacity:.6 }
</style>
<script>
(() => {
  // A responsive recovery view must keep the kiosk watchdog alive too.
  const beat = () => fetch('/api/kiosk-heartbeat', {
    method:'POST', headers:{'X-Kiosk-Control':'1'}, signal:AbortSignal.timeout(3000)
  }).catch(() => {})
  beat()
  setInterval(beat, 4000)

  let failed = false
  const key = 'kiosk-retries'
  const delays = [2000, 6000, 15000]
  function recover() {
    if (failed) return
    const panel = document.getElementById('kiosk-recovery')
    if (!panel) {
      document.addEventListener('DOMContentLoaded', recover, {once:true})
      return
    }
    failed = true
    panel.hidden = false
    const root = document.getElementById('root')
    if (root) root.inert = true
    const button = panel.querySelector('button')
    const label = panel.querySelector('[role=status]')
    let count = delays.length
    try { count = Number(sessionStorage.getItem(key) || 0) } catch {}
    let timer
    const retry = async () => {
      clearTimeout(timer)
      if (button.disabled) return
      button.disabled = true
      label.textContent = 'Restoring dashboard…'
      try {
        // Do not navigate into a browser network error during a backend restart.
        const reply = await fetch('/', {cache:'no-store', signal:AbortSignal.timeout(4000)})
        if (!reply.ok || !(await reply.text()).includes('id="root"')) throw Error()
        try { sessionStorage.setItem(key, String(count + 1)) } catch {}
        location.reload()
      } catch {
        label.textContent = 'Waiting for dashboard'
        button.disabled = false
        timer = setTimeout(retry, 5000)
      }
    }
    button.onclick = retry
    if (count < delays.length) timer = setTimeout(retry, delays[count])
    else label.textContent = 'Dashboard unavailable'
  }
  const blank = () => !document.getElementById('root')?.firstElementChild
  addEventListener('error', event => {
    const element = event.target
    if (element?.tagName === 'SCRIPT' || element?.rel === 'stylesheet' ||
        (element === window && blank())) recover()
  }, true)
  addEventListener('vite:preloadError', recover)
  addEventListener('unhandledrejection', () => { if (blank()) recover() })
  addEventListener('kiosk-render-failed', recover)
  addEventListener('kiosk-reload', event => {
    event.preventDefault()
    recover()
    document.querySelector('#kiosk-recovery button')?.click()
  })
  // Catch an empty root even if boot or rendering failed without an exception.
  setTimeout(() => {
    if (blank()) recover()
    const root = document.getElementById('root')
    if (root) new MutationObserver(() => { if (blank()) recover() }).observe(root, {childList:true})
  }, 15000)
  setTimeout(() => {
    if (!failed && !blank()) { try { sessionStorage.removeItem(key) } catch {} }
  }, 60000)
})()
</script>`

const panel = `<div id="kiosk-recovery" hidden>
  <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-linecap="round" aria-hidden="true">
    <circle cx="32" cy="32" r="27" stroke-width="2" stroke-dasharray="1 13.14"/>
    <path d="M32 15V32L44 39" stroke-width="4"/>
  </svg>
  <div role="status">Restoring dashboard…</div>
  <button type="button">Retry</button>
</div>`

export function kioskPage(html: string): string {
  return html.replace('<head>', () => '<head>' + head).replace('<body>', () => '<body>' + panel)
}

export const unavailablePage = kioskPage(
  '<!doctype html><html><head><meta charset="utf-8"><title>Dashboard</title></head>' +
  '<body><script>window.dispatchEvent(new Event("kiosk-render-failed"))</script></body></html>'
)
