import { useCallback, useEffect, useRef, useState } from 'react'

const notices: Record<string, string> = {
  stopped: 'Test location off. Check your real position before driving.',
  complete: 'Five minutes elapsed. Check your real position before driving.',
  noFix: 'No location updates went through for 30 seconds. Test location is off.',
  unavailable: 'Location unavailable. Check the CarPlay connection.',
  expired: 'Test location expired. Check your real position before driving.',
  disconnected: 'CarPlay interrupted. Check your real position before driving.'
}

// The receiver owns the test clock. Never infer that Maps accepted a fix from a video frame.
export function useLocationDemo() {
  const [label, setLabel] = useState('')
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState('')
  const open = useRef(false)
  const start = useCallback(() => {
    open.current = true
    setNotice('')
    setSending(false)
    setLabel('Waiting for the iPhone to request location…')
  }, [])
  const finish = useCallback((reason: string) => {
    if (!open.current) return
    open.current = false
    setSending(false)
    setLabel('')
    setNotice(notices[reason] ?? notices.disconnected)
  }, [])
  const stop = useCallback(() => finish('stopped'), [finish])
  const onStatus = useCallback((status: string) => {
    if (!open.current) return
    if (status === 'waiting') {
      setSending(false)
      setLabel('Waiting for the iPhone to request location…')
    } else if (/^sending:\d{1,3}$/.test(status)) {
      const seconds = Number(status.slice(8))
      setSending(true)
      setLabel('Sending museum location · ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + ' left')
    } else finish(status)
  }, [finish])
  useEffect(() => {
    if (!notice) return
    const timeout = window.setTimeout(() => setNotice(''), 60_000)
    return () => window.clearTimeout(timeout)
  }, [notice])
  return { active: Boolean(label), sending, label, notice, start, stop, onStatus }
}
