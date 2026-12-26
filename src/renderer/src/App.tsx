import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import AccessTimeRoundedIcon from '@mui/icons-material/AccessTimeRounded'
import CameraAltRoundedIcon from '@mui/icons-material/CameraAltRounded'
import MusicNoteRoundedIcon from '@mui/icons-material/MusicNoteRounded'
import PhoneRoundedIcon from '@mui/icons-material/PhoneRounded'
import SettingsRoundedIcon from '@mui/icons-material/SettingsRounded'
import Camera from './components/Camera'
import PlayPortSurface, { type PlayPortView } from './components/PlayPortSurface'
import PorscheClock from './components/clock/PorscheClock'
import SystemMenu from './components/SystemMenu'
import { useCarplayStore, useStatusStore } from './store/store'
import { updateCameras } from './utils/cameraDetection'
import { useLocationDemo } from './useLocationDemo'
import './Dashboard.css'

const DEFAULT_BACKGROUND = '#000000'
const dashboardTime = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export default function App(): React.JSX.Element {
  const settings = useCarplayStore((state) => state.settings)
  const saveSettings = useCarplayStore((state) => state.saveSettings)
  const setCameraFound = useStatusStore((state) => state.setCameraFound)
  const reverse = useStatusStore((state) => state.reverse)
  const [time, setTime] = useState(new Date())
  const [view, setView] = useState<PlayPortView>('map')
  // Start on the clock while the CarPlay session connects underneath.
  const [clockOpen, setClockOpen] = useState(true)
  const [cameraOpen, setCameraOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [mapControlsOpen, setMapControlsOpen] = useState(false)
  const [mapAvailable, setMapAvailable] = useState(false)
  const [mapDisplayOverride, setMapDisplayOverride] = useState<'map' | 'carplay' | null>(null)
  const [carplayPaused, setCarplayPaused] = useState(false)
  const [carplayLive, setCarplayLive] = useState(false)
  const demo = useLocationDemo()
  const { active: demoActive, stop: stopDemo } = demo

  useEffect(() => {
    if (!demoActive) return
    if (reverse) { stopDemo(); return }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); stopDemo() }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [demoActive, reverse, stopDemo])

  useEffect(() => {
    let active = true
    let timer: number | undefined
    const poll = async () => {
      try {
        const mode = await window.carplay.network.getWifiMode()
        if (active) setCarplayPaused(mode.available && mode.mode === 'internet')
      } catch {}
      if (active) timer = window.setTimeout(poll, 3_000)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [])

  const backgroundColor = DEFAULT_BACKGROUND
  const bigmapDefaultMode = settings?.bigmapDefaultMode !== false
  const presentedBigmapMode = (mapDisplayOverride === 'map' || (mapDisplayOverride === null && bigmapDefaultMode))
  const presentedView = mapDisplayOverride === 'map' ? 'map' : view
  const mapExpanded = presentedBigmapMode && presentedView === 'map'
  const cameraVisible = cameraOpen || reverse
  const mapVisible = (presentedView === 'map' || !presentedBigmapMode) && !cameraVisible && !clockOpen && !settingsOpen
  const mapAvailabilityChanged = useCallback((available: boolean) => {
    setMapAvailable(available)
    if (!available) setMapDisplayOverride(null)
  }, [])

  const changeMapPresentation = useCallback((expanded: boolean) => {
    setMapDisplayOverride(expanded ? 'map' : 'carplay')
    setMapControlsOpen(false)
  }, [])

  useEffect(() => {
    if (!mapVisible) setMapControlsOpen(false)
  }, [mapVisible])

  useEffect(() => {
    const timer = window.setInterval(() => setTime(new Date()), 1_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!settings) return
    updateCameras(setCameraFound, saveSettings, settings)
  }, [saveSettings, setCameraFound, settings])

  const selectView = (next: Exclude<PlayPortView, 'map'>) => {
    setClockOpen(false)
    setCameraOpen(false)
    setMapDisplayOverride(null)
    if (!bigmapDefaultMode) setMapControlsOpen(false)
    setView((current) => current === next ? 'map' : next)
  }

  return (
    <div className="dashboard-page" style={{ backgroundColor }}>
      <section className="round-dashboard" style={{ backgroundColor }}
        data-display-mode={presentedBigmapMode ? 'bigmap-default-mode' : 'normal-carplay'}
        data-map-preview={mapDisplayOverride ?? 'default'} data-map-feed-available={mapAvailable}>
        <PlayPortSurface view={view} mapExpanded={mapDisplayOverride === 'map'}
          mapVisible={mapVisible}
          demoActive={demoActive} onDemoStatus={demo.onStatus}
          carplayPaused={carplayPaused} onLiveChange={setCarplayLive}
          bigmapDefaultMode={presentedBigmapMode} onMapAvailable={mapAvailabilityChanged}
          mapPinchEnabled={mapAvailable && !settingsOpen && !cameraVisible && !clockOpen}
          mapPinchExpanded={mapExpanded} onMapPinch={changeMapPresentation} />

        {(presentedBigmapMode || !carplayLive || carplayPaused) && mapVisible && !mapControlsOpen && (
          <header className="top-hud" aria-label="Time">
            <time>
              <svg viewBox="0 0 1000 1000">
                {/* The path runs from 9 to 6 along the lower rim, centred at 7:30. */}
                <defs><path id="dashboard-time-arc" d="M35 500 A465 465 0 0 0 500 965" /></defs>
                <text textAnchor="middle">
                  <textPath href="#dashboard-time-arc" startOffset="50%">{dashboardTime.format(time)}</textPath>
                </text>
              </svg>
            </time>
          </header>
        )}

        {clockOpen && (
          <div className="dashboard-overlay clock-overlay">
            <PorscheClock variant="full" onExit={() => setClockOpen(false)} />
          </div>
        )}

        {cameraVisible && (
          <div className="dashboard-overlay camera-overlay">
            <Camera settings={settings} showAdjustments={!reverse} />
          </div>
        )}

        {settingsOpen && (
          <div className="dashboard-overlay settings-overlay">
            <SystemMenu
              carplayLive={carplayLive && !carplayPaused && !reverse}
              locationTest={demo}
              bigmapDefaultMode={bigmapDefaultMode}
              onBigmapDefaultModeChange={(value) => {
                if (settings) saveSettings({ ...settings, bigmapDefaultMode: value })
                setMapDisplayOverride(null)
                setView('map')
                setMapControlsOpen(false)
              }}
              onClose={() => setSettingsOpen(false)}
            />
          </div>
        )}

        {mapVisible && (
          <DockToggle open={mapControlsOpen} onChange={setMapControlsOpen} />
        )}

        {!settingsOpen && !reverse && !clockOpen && (
          <nav id="dashboard-controls" className="dashboard-dock" aria-label="Dashboard controls"
            data-map={(presentedView === 'map' || !presentedBigmapMode) && !cameraOpen} hidden={mapVisible && !mapControlsOpen}>
            <DockButton
              label="Clock"
              active={clockOpen}
              onClick={() => {
                setCameraOpen(false)
                setMapDisplayOverride(null)
                setClockOpen((open) => !open)
              }}
              icon={<AccessTimeRoundedIcon />}
            />
            <DockButton
              label="Media"
              active={!clockOpen && !cameraOpen && view === 'media'}
              onClick={() => selectView('media')}
              icon={<MusicNoteRoundedIcon />}
            />
            <DockButton
              label="Phone"
              active={!clockOpen && !cameraOpen && view === 'phone'}
              onClick={() => selectView('phone')}
              icon={<PhoneRoundedIcon />}
            />
            <DockButton
              label="Camera"
              active={cameraOpen}
              onClick={() => {
                setClockOpen(false)
                setMapDisplayOverride(null)
                setCameraOpen((open) => !open)
              }}
              icon={<CameraAltRoundedIcon />}
            />
            <DockButton
              label="Settings"
              active={false}
              onClick={() => setSettingsOpen(true)}
              icon={<SettingsRoundedIcon />}
            />
          </nav>
        )}
      </section>
    </div>
  )
}

function DockToggle({ open, onChange }: { open: boolean; onChange(open: boolean): void }) {
  const start = useRef<{ id: number; x: number; y: number } | null>(null)
  const dragged = useRef(false)
  return (
    <>
      {open && (
        <button type="button" className="dock-dismiss" tabIndex={-1}
          aria-label="Dismiss dashboard controls" onClick={() => onChange(false)} />
      )}
      <div className="dock-swipe-zone" data-open={open}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return
          dragged.current = false
          if (open) return
          start.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
          // Keep the original tap target even when a swipe leaves the bottom edge.
          if (event.target instanceof Element) event.target.setPointerCapture(event.pointerId)
        }}
        onPointerCancel={() => { start.current = null }}
        onPointerUp={event => {
          const down = start.current
          if (!down || down.id !== event.pointerId) return
          start.current = null
          const bounds = event.currentTarget.parentElement!.getBoundingClientRect()
          const dx = Math.abs(event.clientX - down.x) / bounds.width
          const up = (down.y - event.clientY) / bounds.height
          dragged.current = Math.hypot(dx, up) > .035
          if (up >= .075 && up > dx) onChange(true)
        }}>
        <button type="button" className="dock-toggle"
          aria-label={open ? 'Hide dashboard controls' : 'Show dashboard controls'}
          aria-expanded={open} aria-controls="dashboard-controls"
          onClick={event => {
            // A captured swipe can generate a click after opening. Keep keyboard clicks.
            if (!dragged.current || event.detail === 0) onChange(!open)
          }}
        />
      </div>
    </>
  )
}

function DockButton({
  label,
  active,
  onClick,
  icon
}: {
  label: string
  active: boolean
  onClick(): void
  icon: ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="dock-button"
      data-active={active}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
    >
      {icon}
    </button>
  )
}
