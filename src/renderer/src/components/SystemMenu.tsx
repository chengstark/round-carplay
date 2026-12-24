import { useCallback, useEffect, useRef, useState } from 'react'
import BrightnessControls from './BrightnessControls'
import type { IpAddress, WifiNetwork, WifiMode, WifiModeStatus } from '../../../main/network/NetworkService'
import type { SystemUpdateStatus } from '../../../main/update/SystemUpdateService'
import './SystemMenu.css'
import { readDeveloperControls, saveDeveloperControls } from '../developerControls'
import { switchWifiModeConfirmed } from '../wifiModeSwitch'
import type { useLocationDemo } from '../useLocationDemo'

type Page = 'home' | 'wifi' | 'system' | 'developer' | 'location'
type PhoneStatus = { state: string; message: string; code?: string; connected?: boolean }
type Props = {
  bigmapDefaultMode: boolean
  onBigmapDefaultModeChange(value: boolean): void
  carplayLive: boolean
  locationTest: ReturnType<typeof useLocationDemo>
  onClose(): void
}
const titles: Record<Page, string> = { home: 'Settings', wifi: 'Wi-Fi', system: 'System', developer: 'Developer', location: 'Test location' }

export function SettingsIcon({ name }: { name: 'back' | 'wifi' | 'system' | 'next' }): React.JSX.Element {
  const paths = {
    back: 'M15 5l-7 7 7 7',
    next: 'M9 5l7 7-7 7',
    wifi: 'M3 9a15 15 0 0 1 18 0M6 13a10 10 0 0 1 12 0M9 17a5 5 0 0 1 6 0M12 21h.01',
    system: 'M12 3v8M6 5a9 9 0 1 0 12 0'
  }
  return <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}

export default function SystemMenu({ bigmapDefaultMode, onBigmapDefaultModeChange, carplayLive, locationTest, onClose }: Props): React.JSX.Element {
  const [page, setPage] = useState<Page>('home')
  const [developer, setDeveloper] = useState(readDeveloperControls)
  // Only dismiss the confirmation after the receiver has queued a location.
  // Opening Settings again must never close it automatically.
  useEffect(() => {
    if (page === 'location' && locationTest.sending) onClose()
  }, [page, locationTest.sending, onClose])
  const changeDeveloper = (value: typeof developer) => {
    if (!value.enabled && locationTest.active) locationTest.stop()
    const next = { ...value, showMousePointer: value.enabled && value.showMousePointer }
    setDeveloper(next)
    saveDeveloperControls(next)
  }
  const dialog = useRef<HTMLElement>(null)
  const [networks, setNetworks] = useState<WifiNetwork[]>([])
  const [addresses, setAddresses] = useState<IpAddress[]>([])
  const [available, setAvailable] = useState<boolean | null>(null)
  const [selected, setSelected] = useState<WifiNetwork | null>(null)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [message, setMessage] = useState('')
  const [update, setUpdate] = useState<SystemUpdateStatus>({ state: 'idle', message: 'Your dashboard software' })
  const [confirmReboot, setConfirmReboot] = useState(false)
  const [rebooting, setRebooting] = useState(false)
  useEffect(() => {
    if (!rebooting) return
    const timer = window.setTimeout(() => {
      setRebooting(false)
      setConfirmReboot(false)
      setUpdate({ state: 'error', message: 'The Pi has not restarted. Restart was not confirmed; the controls are available again.' })
    }, 60_000)
    return () => window.clearTimeout(timer)
  }, [rebooting])
  const [phone, setPhone] = useState<PhoneStatus | null>(null)
  const phoneRequest = useRef<{ posting: boolean } | null>(null)
  const phoneConnected = (phone?.state === 'paired' && phone.connected === true) ||
    (carplayLive && (phone?.state === 'paired' || phone?.state === 'connecting'))
  const [wifiMode, setWifiMode] = useState<WifiModeStatus | null>(null)
  const [modeChanging, setModeChanging] = useState(false)
  const [pendingMode, setPendingMode] = useState<WifiMode | null>(null)
  const [modeMessage, setModeMessage] = useState('')
  const [modeUnconfirmed, setModeUnconfirmed] = useState(false)
  const [recording, setRecording] = useState<{ enabled: boolean; capture?: { running?: boolean; events?: number; frames?: number; updatedMs?: number } } | null>(null)
  useEffect(() => {
    let mounted = true
    const poll = () => { void fetch('/api/recording').then(r => r.json()).then(value => { if (mounted) setRecording(value) }).catch(() => undefined) }
    poll(); const timer = window.setInterval(poll, 2000)
    return () => { mounted = false; window.clearInterval(timer) }
  }, [])
  useEffect(() => {
    if ((page !== 'developer' && page !== 'location') || modeChanging) return
    let active = true
    let timer: number | undefined
    const poll = async () => {
      try {
        const value = await window.carplay.network.getWifiMode()
        if (!active) return
        setWifiMode(value)
        setModeUnconfirmed(false)
      } catch {
        if (active) setModeUnconfirmed(true)
      }
      if (active) timer = window.setTimeout(poll, 5_000)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [page, modeChanging])
  const switchWifiMode = async (mode: WifiMode) => {
    if (modeChanging) return
    setPendingMode(mode)
    setModeChanging(true)
    setModeMessage(mode === 'carplay'
      ? 'Starting the Pi hotspot… Your iPhone will reconnect automatically. Please wait.'
      : 'Joining internet Wi-Fi… CarPlay will stop. Please wait.')
    try {
      const result = await switchWifiModeConfirmed(window.carplay.network, mode)
      setWifiMode(result)
      setModeMessage(result.ok ? '' : result.message || 'Could not change Wi-Fi mode.')
      if (result.ipAddresses) setAddresses(result.ipAddresses)
    } catch { setModeMessage('Wi-Fi mode not confirmed. Check the active mode before trying again.') }
    finally { setModeChanging(false); setPendingMode(null) }
  }
  const refreshPhone = useCallback(async (action?: PhoneStatus) => {
    // A tap supersedes an older poll. Only the latest request may update
    // the button, and neither another tap nor a poll can overtake a POST.
    if (phoneRequest.current && (!action || phoneRequest.current.posting)) return
    const request = { posting: !!action }
    phoneRequest.current = request
    if (action) setPhone(action.state === 'paired'
      ? { state: 'connecting', message: 'Connecting with your saved Bluetooth pairing…' }
      : { state: 'pairing', message: 'Opening pairing. Follow the instructions shown here.' })
    try {
      const response = await fetch('/api/phone', { method: action ? 'POST' : 'GET', signal: AbortSignal.timeout(5000) })
      const status = await response.json()
      if (phoneRequest.current === request && typeof status.state === 'string') setPhone(status)
    } catch {
      if (action && phoneRequest.current === request) {
        setPhone({ state: 'waiting', message: 'Checking whether the Pi received your request…' })
      }
    } finally {
      if (phoneRequest.current === request) phoneRequest.current = null
    }
  }, [])
  useEffect(() => {
    const poll = () => { void refreshPhone() }
    poll()
    const timer = window.setInterval(poll, 2000)
    return () => { phoneRequest.current = null; window.clearInterval(timer) }
  }, [refreshPhone])

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialog.current?.querySelector<HTMLButtonElement>('.settings-back')?.focus()
    return () => previous?.focus()
  }, [])

  useEffect(() => {
    let active = true
    const remove = window.carplay.update.onStatus(value => { if (active) setUpdate(value) })
    void window.carplay.update.getStatus().then(value => { if (active) setUpdate(value) }).catch(() => {
      if (active) setUpdate({ state: 'error', message: 'Update status unavailable.' })
    })
    void window.carplay.network.getIpAddresses().then(value => { if (active) setAddresses(value) }).catch(() => undefined)
    return () => { active = false; remove() }
  }, [])

  const scan = useCallback(async () => {
    setScanning(true)
    try {
      const value = await window.carplay.network.scanWifi()
      setAvailable(value.available)
      setNetworks(value.networks)
      setAddresses(value.ipAddresses)
      setMessage(value.error || (value.available ? '' : 'Wi-Fi is unavailable. Try scanning again.'))
    } catch { setMessage('Could not check nearby networks. Try scanning again.') }
    finally { setScanning(false) }
  }, [])
  useEffect(() => { if (page === 'wifi') void scan() }, [page, scan])

  const back = () => {
    if (confirmReboot) setConfirmReboot(false)
    else if (page === 'location') setPage('developer')
    else if (selected) { setSelected(null); setPassword(''); setShowPassword(false); setMessage('') }
    else if (page === 'home') onClose()
    else { setPage('home'); setMessage('') }
  }
  const connect = async () => {
    if (!selected || connecting) return
    setConnecting(true)
    setMessage('Connecting…')
    try {
      const result = await window.carplay.network.connectWifi(selected.ssid, password)
      setMessage(result.message)
      setAddresses(result.ipAddresses)
      if (result.ok) { setSelected(null); setPassword(''); void scan() }
    } catch { setMessage('Connection not confirmed. Check Wi-Fi and try again.') }
    finally { setConnecting(false) }
  }
  const updateSoftware = async () => {
    setUpdate({ state: 'pulling', message: 'Checking and updating…' })
    try { setUpdate(await window.carplay.update.start()) }
    catch { setUpdate({ state: 'error', message: 'Update not confirmed. Check the update status again.' }) }
  }
  const reboot = async () => {
    setRebooting(true)
    try {
      const result = await window.carplay.update.reboot()
      if (!result.ok) { setUpdate({ state: 'error', message: result.message }); setRebooting(false); setConfirmReboot(false) }
    } catch { setUpdate({ state: 'error', message: 'Restart not confirmed. Try again.' }); setRebooting(false); setConfirmReboot(false) }
  }
  const updating = ['pulling', 'building', 'installing'].includes(update.state)
  const locationBlocked = !developer.enabled ? 'Enable developer controls first.'
    : updating || rebooting || connecting || scanning || modeChanging || wifiMode?.switching
      ? 'Wait for maintenance to finish.'
      : !wifiMode?.available || modeUnconfirmed ? 'Waiting for Wi-Fi mode confirmation.'
      : !carplayLive || wifiMode.mode !== 'carplay' || !wifiMode.connected ? 'Connect your iPhone in CarPlay mode first.' : ''
  const stopLocation = locationTest.active && (
    <div className="settings-note" role="status">
      <p>{locationTest.label}</p>
      <button type="button" className="settings-action settings-primary" onClick={locationTest.stop}>Stop test location</button>
    </div>
  )
  useEffect(() => {
    if (!updating) return
    const timer = window.setInterval(() => {
      void window.carplay.update.getStatus().then(setUpdate).catch(() => undefined)
    }, 3_000)
    return () => window.clearInterval(timer)
  }, [updating])

  return (
    <section ref={dialog} className="round-settings" role="dialog" aria-modal="true" aria-label="Settings" onKeyDown={event => {
      if (event.key === 'Escape' && !connecting && !rebooting) { event.preventDefault(); back() }
      if (event.key !== 'Tab') return
      const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') || [])
      const first = controls[0], last = controls[controls.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }}>
      <header className="settings-header">
        <button type="button" className="settings-back" onClick={back} aria-label={page === 'home' ? 'Close settings' : 'Back'} disabled={connecting || rebooting}>
          <SettingsIcon name="back" />
        </button>
        <h1>{titles[page]}</h1>
        <span className="settings-header-balance" aria-hidden="true" />
      </header>

      <div className={`settings-body ${page === 'home' ? 'settings-home' : ''}`} key={page + (selected?.ssid || '')} tabIndex={-1}>
        {page === 'home' && <>
          {stopLocation}
          {locationTest.notice && <p className="settings-note" role="status">{locationTest.notice}</p>}
          <div className="settings-display-mode">
            <button type="button" className="settings-action settings-secondary" role="switch"
              id="bigmap-default-mode" aria-label="Big map default mode" aria-checked={bigmapDefaultMode}
              onClick={() => onBigmapDefaultModeChange(!bigmapDefaultMode)}>
              Big map default mode: {bigmapDefaultMode ? 'On' : 'Off'}
            </button>
            <p className="settings-note">{bigmapDefaultMode ? 'Full map dashboard. Switch off for normal CarPlay.' : 'Normal CarPlay, fitted to the round screen.'}</p>
          </div>
          <BrightnessControls />
          {phone && <div className="settings-note" role="status">
            <strong>CarPlay phone</strong><p>{phoneConnected ? 'CarPlay is connected.' : phone.message}</p>
            {phone.code && <p style={{ fontSize: 28, letterSpacing: 4 }}>{phone.code}</p>}
            <button className="settings-action settings-primary" type="button"
              disabled={phoneConnected || ['pairing', 'connecting', 'paused', 'waiting'].includes(phone.state)}
              onClick={() => void refreshPhone(phone)}>
              {phoneConnected ? 'Connected' : phone.state === 'paused' ? 'CarPlay paused'
                : phone.state === 'waiting' ? 'Checking…' : phone.state === 'connecting' ? 'Connecting…'
                : phone.state === 'pairing' ? 'Pairing…' : phone.state === 'paired' ? 'Connect iPhone'
                : phone.state === 'enrolling' ? 'Finish pairing' : 'Pair iPhone'}
            </button>
          </div>}
          <nav className="settings-categories" aria-label="Settings sections">
            {([
              { id: 'wifi', label: 'Wi-Fi', detail: 'Network connection', icon: 'wifi' },
              { id: 'system', label: 'System', detail: 'Updates & device info', icon: 'system' },
              { id: 'developer', label: 'Developer', detail: 'Testing controls', icon: 'system' }
            ] as const).map(item => (
              <button type="button" className="settings-category" key={item.id} onClick={() => setPage(item.id)}>
                <SettingsIcon name={item.icon} />
                <span><strong>{item.label}</strong><small>{item.detail}</small></span>
                <SettingsIcon name="next" />
              </button>
            ))}
          </nav>
        </>}

        {page === 'wifi' && <>
          {selected ? <>
            <p className="settings-eyebrow">JOIN NETWORK</p>
            <h2 className="settings-network-title">{selected.ssid}</h2>
            {selected.security && <label className="settings-field">
              <span>{selected.saved ? 'New password (optional)' : 'Password'}</span>
              <input type={showPassword ? 'text' : 'password'} value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" disabled={connecting} />
            </label>}
            {selected.security && <button type="button" className="settings-action settings-secondary" onClick={() => setShowPassword(value => !value)} aria-pressed={showPassword}>{showPassword ? 'Hide password' : 'Show password'}</button>}
            <p className="settings-note">Joining a network selects Internet mode and pauses CarPlay. {selected.saved && 'Leave the password blank to use the saved connection.'}</p>
            <button type="button" className="settings-action settings-primary" disabled={connecting || Boolean(selected.security && !selected.saved && !password)} onClick={() => void connect()}>{connecting ? 'Connecting…' : selected.saved ? 'Connect' : 'Join network'}</button>
          </> : <>
            <div className="settings-page-intro"><p>{available === false ? 'Network connection' : 'Choose your network'}</p>{available !== false && <button type="button" className="settings-action settings-secondary" disabled={scanning} onClick={() => void scan()}>{scanning ? 'Scanning…' : 'Scan again'}</button>}</div>
            <div className="settings-network-list">
              {networks.map(network => <button type="button" className="settings-category" key={network.ssid} onClick={() => {
                setSelected(network); setPassword(''); setMessage(''); setShowPassword(false)
              }} aria-label={`${network.ssid}${network.connected ? ', connected' : ''}`}>
                <SettingsIcon name="wifi" />
                <span><strong>{network.ssid}</strong><small>{network.connected ? 'Connected' : `${network.saved ? 'Saved' : network.security ? 'Secured' : 'Open'} · ${network.signal}% signal`}</small></span>
                {network.connected ? <span className="settings-connected-dot" aria-label="Connected" /> : <SettingsIcon name="next" />}
              </button>)}
            </div>
            {!scanning && !networks.length && available !== false && <p className="settings-note">No networks found. Try scanning again.</p>}
          </>}
          {message && <p className="settings-note" role="status">{message}</p>}
        </>}

        {page === 'developer' && <>
          {recording?.enabled && <p className="settings-note" role="status">{recording.capture?.running && Date.now()-(recording.capture.updatedMs || 0)<10000 ? 'Diagnostics recording' : 'Recorder waiting or restarting'} · {recording.capture?.events ?? 0} events · {recording.capture?.frames ?? 0} screen frames</p>}
          <button type="button" className="settings-action settings-secondary" role="switch" aria-checked={developer.enabled}
            onClick={() => changeDeveloper({ ...developer, enabled: !developer.enabled })}>
            Enable developer controls: {developer.enabled ? 'On' : 'Off'}
          </button>
          <button type="button" className="settings-action settings-secondary" role="switch" aria-checked={developer.showMousePointer}
            disabled={!developer.enabled} onClick={() => changeDeveloper({ ...developer, showMousePointer: !developer.showMousePointer })}>
            Show mouse pointer: {developer.showMousePointer ? 'On' : 'Off'}
          </button>
          <p className="settings-note">Use the pointer for testing with a mouse. Touch controls work with it hidden.</p>
          {stopLocation || <>
            <button type="button" className="settings-action settings-secondary" id="test-location"
              disabled={!!locationBlocked} onClick={() => setPage('location')}>Test location</button>
            {locationBlocked && <p className="settings-note">{locationBlocked}</p>}
            {locationTest.notice && <p className="settings-note" role="status">{locationTest.notice}</p>}
          </>}
          <p className="settings-eyebrow">WI-FI MODE</p>
          <p className="settings-note settings-mode-status" role="status" aria-live="polite" aria-busy={modeChanging}>
            {modeUnconfirmed && !modeChanging ? 'Wi-Fi status unavailable. Retrying…' : modeMessage || (updating ? 'Installing an update. Wi-Fi controls will be available when it finishes.'
              : !developer.enabled ? 'Enable developer controls to change Wi-Fi mode.'
              : !wifiMode ? 'Checking Wi-Fi mode…'
              : !wifiMode.available ? wifiMode.message
              : wifiMode.switching ? 'Switching Wi-Fi. Waiting for the Pi to confirm…'
              : wifiMode.mode === 'carplay'
                ? wifiMode.connected ? `Pi hotspot active: ${wifiMode.carSsid}.` : 'Starting the Pi hotspot…'
                : wifiMode.connected ? 'Internet Wi-Fi connected. CarPlay is paused.' : 'Internet mode. Choose a network in Settings → Wi-Fi.')}
          </p>
          {developer.enabled && !updating && !modeChanging && (modeUnconfirmed || !wifiMode?.available) &&
            <button type="button" className="settings-action settings-secondary" onClick={() => {
              if (window.dispatchEvent(new Event('kiosk-reload', { cancelable: true }))) window.location.reload()
            }}>
              Reload dashboard
            </button>}
          <button type="button" id="wifi-mode-carplay" className="settings-action settings-secondary"
            aria-pressed={wifiMode?.mode === 'carplay'} disabled={!developer.enabled || !wifiMode?.available || modeChanging || updating}
            onClick={() => void switchWifiMode('carplay')}>
            {pendingMode === 'carplay' ? 'Starting hotspot…' : `CarPlay mode${wifiMode?.mode === 'carplay' && wifiMode.connected ? ' · Active' : ''}`}
          </button>
          <button type="button" id="wifi-mode-internet" className="settings-action settings-secondary"
            aria-pressed={wifiMode?.mode === 'internet'} disabled={!developer.enabled || !wifiMode?.available || modeChanging || updating}
            onClick={() => void switchWifiMode('internet')}>
            {pendingMode === 'internet' ? 'Joining internet Wi-Fi…' : `Internet mode${wifiMode?.mode === 'internet' && wifiMode.connected ? ' · Active' : ''}`}
          </button>
          <p className="settings-note">CarPlay mode creates the Pi’s own Wi-Fi for driving. Internet mode pauses CarPlay and joins your saved network for updates. Choose a different internet network in Settings → Wi-Fi. The selected mode is remembered after reboot.</p>
          {wifiMode?.carSsid && <p className="settings-note">Car network: {wifiMode.carSsid}</p>}
          {wifiMode?.internetSsid && <p className="settings-note">Internet network: {wifiMode.internetSsid}</p>}
          <button type="button" id="developer-restart-pi" className="settings-action settings-secondary"
            disabled={modeChanging || updating} onClick={() => { setPage('system'); setConfirmReboot(true) }}>
            Restart Pi
          </button>
        </>}

        {page === 'location' && (
          <div className="settings-confirm">
            <h2>National Air and Space Museum</h2>
            <p className="settings-description">Jefferson Drive · Washington, DC</p>
            {stopLocation || <>
              <p className="settings-description">Your iPhone apps may use this fixed position for five minutes. Stop in Settings and verify your real location before driving.</p>
              {(locationTest.notice || locationBlocked) && <p className="settings-note" role="status">{locationTest.notice || locationBlocked}</p>}
              <button type="button" className="settings-action settings-primary" disabled={!!locationBlocked}
                onClick={locationTest.start}>I’m parked · Use this location</button>
              <button type="button" className="settings-action settings-secondary" onClick={back}>Cancel</button>
            </>}
          </div>
        )}

        {page === 'system' && <>
          {confirmReboot ? <div className="settings-confirm">
            <h2>Restart dashboard?</h2>
            <p className="settings-description">CarPlay and the camera will disconnect briefly.</p>
            <button type="button" className="settings-action settings-primary" onClick={() => void reboot()} disabled={rebooting}>{rebooting ? 'Restarting…' : 'Restart now'}</button>
            <button type="button" className="settings-action settings-secondary" onClick={() => setConfirmReboot(false)} disabled={rebooting}>Cancel</button>
          </div> : <>
            <p className="settings-eyebrow">DASHBOARD SOFTWARE</p>
            <p className="settings-note">Updates download over Wi-Fi. Installing briefly disconnects CarPlay. Automatic updates wait until CarPlay is idle.</p>
            <p className="settings-note" role="status" data-error={update.state === 'error'}>{update.message}</p>
            <button type="button" className="settings-action settings-primary" disabled={updating} onClick={() => void updateSoftware()}>{updating ? 'Updating…' : 'Check for updates'}</button>
            <button type="button" id="system-restart-pi" className="settings-action settings-secondary"
              disabled={updating || modeChanging} onClick={() => setConfirmReboot(true)}>
              {update.state === 'success' ? 'Restart to finish' : 'Restart Pi'}
            </button>
            <div className="settings-device-info">
              <p className="settings-eyebrow">CONNECTION DETAILS</p>
              {addresses.length ? addresses.map(item => <p key={item.interface + item.address}><span>{item.interface}</span><span>{item.address}</span></p>) : <p>No network address</p>}
            </div>
          </>}
        </>}
      </div>
    </section>
  )
}
