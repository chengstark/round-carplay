import { useRef, useState, type ReactNode } from 'react'

type Drag = { id: number; x: number; y: number; width: number; height: number }

/** Pull down from the top cap. Keep the preview and its slider gestures independent. */
export default function CameraDrawer({ children, onClose }: { children: ReactNode; onClose(): void }) {
  const [open, setOpen] = useState(false)
  const [drag, setDrag] = useState<number | null>(null)
  const start = useRef<Drag | null>(null)
  const moved = useRef(false)
  const close = () => { setOpen(false); onClose() }
  const cancel = () => { start.current = null; setDrag(null) }

  return <>
    {open && <button type="button" className="camera-dismiss" tabIndex={-1}
      aria-label="Close camera adjustments" onClick={close} />}
    <div className="camera-drawer" data-open={open} data-dragging={drag !== null}
      onKeyDown={event => { if (event.key === 'Escape' && open) close() }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return
        moved.current = false
        if (event.target.closest('input')) return
        const { width, height } = event.currentTarget.getBoundingClientRect()
        start.current = { id: event.pointerId, x: event.clientX, y: event.clientY, width, height }
        const target = event.target.closest('button') ?? event.currentTarget
        target.setPointerCapture(event.pointerId)
      }}
      onPointerMove={event => {
        const down = start.current
        if (!down || down.id !== event.pointerId) return
        const x = (event.clientX - down.x) / down.width
        const y = (event.clientY - down.y) / down.height
        if (Math.hypot(x, y) < .02 && !moved.current) return
        moved.current = true
        if (Math.abs(y) > Math.abs(x)) setDrag(Math.max(0, Math.min(1, Number(open) + y * 4)))
      }}
      onPointerUp={event => {
        const down = start.current
        if (!down || down.id !== event.pointerId) return
        const x = Math.abs(event.clientX - down.x) / down.width
        const y = (event.clientY - down.y) / down.height
        cancel()
        if (Math.abs(y) < .07 || Math.abs(y) <= x) return
        moved.current = true
        if (!open && y > 0) setOpen(true)
        if (open && y < 0) close()
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}
      onClickCapture={event => {
        // A drag that begins on a tab must not select it on release.
        if (moved.current && event.detail) event.stopPropagation()
      }}>
      {!open && <button type="button" className="camera-pull" aria-label="Open camera adjustments"
        onClick={event => { if (!event.detail) setOpen(true) }} />}
      <section className="camera-picture" aria-label="Camera adjustments" inert={!open}
        style={drag === null ? undefined : { transform: `translateY(${(drag - 1) * 100}%)` }}>
        {children}
      </section>
    </div>
  </>
}
