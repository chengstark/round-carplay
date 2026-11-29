import { useCallback, useEffect, useState, type ReactNode } from 'react'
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
import { EMPTY_SPEED, type SpeedReading } from '../../shared/speedOcr'
import './Dashboard.css'

const DEFAULT_BACKGROUND = '#000000'

export default function App(): React.JSX.Element {
  const settings = useCarplayStore((state) => state.settings)
  const saveSettings = useCarplayStore((state) => state.saveSettings)
  const setCameraFound = useStatusStore((state) => state.setCameraFound)
  const reverse = useStatusStore((state) => state.reverse)
  const [time, setTime] = useState(new Date())
  const [view, setView] = useState<PlayPortView>('map')
  const [clockOpen, setClockOpen] = useState(false)
  const [cameraOpen, setCameraOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [mapControlsOpen, setMapControlsOpen] = useState(false)
  const [mapAvailable, setMapAvailable] = useState(false)
  const [mapDisplayOverride, setMapDisplayOverride] = useState<'map' | 'carplay' | null>(null)
  const [ocrSpeed, setOcrSpeed] = useState<SpeedReading>({ ...EMPTY_SPEED })
  const [carplayPaused, setCarplayPaused] = useState(false)
  const [carplayLive, setCarplayLive] = useState(false)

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
  const presentedBigmapMode = mapDisplayOverride === 'map' || (mapDisplayOverride === null && bigmapDefaultMode)
  const presentedView = mapDisplayOverride === 'map' ? 'map' : view
  const mapExpanded = presentedBigmapMode && presentedView === 'map'
  const cameraVisible = cameraOpen || reverse
  const mapVisible = (presentedView === 'map' || !presentedBigmapMode) && !cameraVisible && !clockOpen && !settingsOpen
  const speedMph = ocrSpeed.current == null ? null :
    ocrSpeed.unit === 'km/h' ? ocrSpeed.current / 1.609344 : ocrSpeed.current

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
          carplayPaused={carplayPaused} onLiveChange={setCarplayLive}
          bigmapDefaultMode={presentedBigmapMode} onSpeed={setOcrSpeed} onMapAvailable={mapAvailabilityChanged}
          mapPinchEnabled={mapAvailable && !settingsOpen && !cameraVisible && !clockOpen}
          mapPinchExpanded={mapExpanded} onMapPinch={changeMapPresentation} />

        {(presentedBigmapMode || !carplayLive || carplayPaused) && !settingsOpen && !cameraVisible && !clockOpen && (
          <header className="top-hud" aria-label="Time and speed">
            <time>{time.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
            <span className="top-hud-divider" aria-hidden="true" />
            <span className="speed-value">
              {speedMph != null ? Math.round(speedMph) : '--'}
              <small>MPH</small>
            </span>
          </header>
        )}

        {clockOpen && (
          <div className="dashboard-overlay clock-overlay">
            <PorscheClock variant="full" onExit={() => setClockOpen(false)} />
          </div>
        )}

        {cameraVisible && (
          <div className="dashboard-overlay camera-overlay">
            <Camera settings={settings} />
          </div>
        )}

        {settingsOpen && (
          <div className="dashboard-overlay settings-overlay">
            <SystemMenu
              bigmapDefaultMode={bigmapDefaultMode}
              onBigmapDefaultModeChange={(value) => {
                if (settings) saveSettings({ ...settings, bigmapDefaultMode: value })
                setMapDisplayOverride(null)
                setView('map')
                setMapControlsOpen(false)
              }}
              gpsSmoothing={settings?.gpsSmoothing ?? 0.55}
              onGpsSmoothingChange={(gpsSmoothing) => {
                if (settings) saveSettings({ ...settings, gpsSmoothing })
              }}
              onClose={() => setSettingsOpen(false)}
            />
          </div>
        )}

        {mapVisible && (
          <button
            type="button"
            className="dock-toggle"
            aria-label={mapControlsOpen ? 'Hide dashboard controls' : 'Show dashboard controls'}
            aria-expanded={mapControlsOpen}
            aria-controls="dashboard-controls"
            onClick={() => setMapControlsOpen(open => !open)}
          />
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
      <span>{label}</span>
    </button>
  )
}
