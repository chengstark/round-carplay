import { useCallback, useEffect, useRef, useState } from 'react'

const notices: Record<string, string> = {
  stopped: 'Demo stopped. Check your real position before driving.',
  complete: 'Demo finished. Check your real position before driving.',
  noFix: 'No test location sent. Ending demo.',
  noSession: 'CarPlay didn’t reconnect. Ending demo.',
  unavailable: 'Demo unavailable. Connect CarPlay first.',
  expired: 'Demo timed out. Check your real position before driving.',
  disconnected: 'Demo interrupted. Check your real position before driving.'
}

// The receiver owns the test clock. Never infer that Maps accepted a fix from a video frame.
export function useLocationDemo() {
  const [label, setLabel] = useState('')
  const [notice, setNotice] = useState('')
  const open = useRef(false)
  const start = useCallback(() => {
    open.current = true
    setNotice('')
    setLabel('Reconnecting')
  }, [])
  const finish = useCallback((reason: string) => {
    if (!open.current) return
    open.current = false
    setLabel('')
    setNotice(notices[reason] ?? notices.disconnected)
  }, [])
  const stop = useCallback(() => finish('stopped'), [finish])
  const onStatus = useCallback((status: string) => {
    if (!open.current) return
    if (status === 'reconnecting') setLabel('Reconnecting')
    else if (status === 'waiting') setLabel('Waiting for GPS')
    else if (/^sending:\d{1,3}$/.test(status)) {
      const seconds = Number(status.slice(8))
      setLabel(Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'))
    } else finish(status)
  }, [finish])
  useEffect(() => {
    if (!notice) return
    const timeout = window.setTimeout(() => setNotice(''), 8_000)
    return () => window.clearTimeout(timeout)
  }, [notice])
  return { active: Boolean(label), label, notice, start, stop, onStatus }
}
