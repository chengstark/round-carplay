import React, { useCallback, useEffect, useRef, useState } from 'react'
import { PlayPortAudio } from '../playport/audio'
import {
  parseWireMessage,
  type CarPlayApp,
  type ClientMessage,
  type NavigationViewState,
  type ServerMessage,
  type VehicleUiSnapshot
} from '../playport/protocol'
import { PlayPortVideo } from '../playport/video'
import { MapFeedAvailability } from '../playport/mapFeed'
import { MapDoubleTap, MapPinchGesture } from '../playport/mapGesture'
import { AppLaunch, type AppLaunchState } from '../playport/appLaunch'
import NavigationTrip from './NavigationTrip'
import ManeuverIcon from './ManeuverIcon'
import { navigationApp } from '../playport/navigation'
import { SpeedReader } from '../playport/speedReader'
import { EMPTY_SPEED, type SpeedReading } from '../../../shared/speedOcr'
import './PlayPortSurface.css'
import { trace, diagnosticPageId } from '../diagnostics'

export type PlayPortView = 'map' | 'media' | 'phone'

type Props = {
  view: PlayPortView
  native?: boolean
  bigmapDefaultMode?: boolean
  mapExpanded?: boolean
  mapVisible?: boolean
  carplayPaused?: boolean
  demoActive?: boolean
  onDemoStatus?: (state: string) => void
  onLiveChange?: (live: boolean) => void
  onMapAvailable?: (available: boolean) => void
  mapPinchEnabled?: boolean
  mapPinchExpanded?: boolean
  onMapPinch?: (expanded: boolean) => void
}

const MAIN_SCREEN_STREAM = 110
const MAP_SCREEN_STREAM = 111

function appForView(view: PlayPortView): CarPlayApp | null {
  return view === 'media' ? 'youtube-music' : view === 'phone' ? 'phone' : null
}

type TouchContact = Extract<ClientMessage, { type: 'touch' }>['contacts'][number]

export default function PlayPortSurface({ view, native = false, bigmapDefaultMode = true, mapExpanded = false, mapVisible = false, carplayPaused = false,
  onLiveChange, onMapAvailable, demoActive = false, onDemoStatus,
  mapPinchEnabled = false, mapPinchExpanded = false, onMapPinch }: Props): React.JSX.Element {
  const visibleView = mapExpanded ? 'map' : view
  const fullCarPlay = native || !bigmapDefaultMode
  // Presentation changes must not recreate the WebSocket or either decoder.
  // Their long-lived callbacks read the active presentation through this ref.
  const fullCarPlayRef = useRef(fullCarPlay)
  fullCarPlayRef.current = fullCarPlay
  const mapCanvas = useRef<HTMLCanvasElement>(null)
  const mainCanvas = useRef<HTMLCanvasElement>(null)
  const socket = useRef<WebSocket | null>(null)
  const demoReply = useRef<((status: string) => void) | null>(null)
  const sessionActive = useRef(false)
  const currentView = useRef(view)
  currentView.current = visibleView
  const activePointer = useRef<number | null>(null)
  const pinch = useRef(new MapPinchGesture())
  const doubleTap = useRef(new MapDoubleTap())
  const pendingTouch = useRef<{ first: TouchContact; last: TouchContact } | null>(null)
  const touchTimer = useRef<number | null>(null)
  const nativeTouchStarted = useRef(false)

  const flushTouch = useCallback(() => {
    if (touchTimer.current !== null) window.clearTimeout(touchTimer.current)
    touchTimer.current = null
    const pending = pendingTouch.current
    pendingTouch.current = null
    if (!pending || activePointer.current === null || socket.current?.readyState !== WebSocket.OPEN) return
    socket.current.send(JSON.stringify({ type: 'touch', contacts: [pending.first] } satisfies ClientMessage))
    nativeTouchStarted.current = true
    if (pending.last !== pending.first) socket.current.send(JSON.stringify({ type: 'touch', contacts: [pending.last] } satisfies ClientMessage))
  }, [])

  const cancelTouch = useCallback(() => {
    if (touchTimer.current !== null) window.clearTimeout(touchTimer.current)
    touchTimer.current = null
    pendingTouch.current = null
    if (nativeTouchStarted.current && socket.current?.readyState === WebSocket.OPEN) {
      socket.current.send(JSON.stringify({ type: 'touch', contacts: [] } satisfies ClientMessage))
    }
    nativeTouchStarted.current = false
    const id = activePointer.current
    activePointer.current = null
    if (id !== null && mainCanvas.current?.hasPointerCapture(id)) mainCanvas.current.releasePointerCapture(id)
  }, [])

  useEffect(() => {
    doubleTap.current.reset()
    if (!mapPinchEnabled) { pinch.current.reset(); cancelTouch() }
  }, [mapPinchEnabled, mapPinchExpanded, cancelTouch])
  const mainPlayer = useRef<PlayPortVideo | null>(null)
  const appLauncher = useRef<AppLaunch | null>(null)
  const [appLaunch, setAppLaunch] = useState<AppLaunchState>({ state: 'idle' })
  if (appLauncher.current === null) {
    appLauncher.current = new AppLaunch((app, requestId) => {
      if (!sessionActive.current || socket.current?.readyState !== WebSocket.OPEN) return false
      socket.current.send(JSON.stringify({ type: 'launchApp', app, requestId } satisfies ClientMessage))
      return true
    }, () => mainPlayer.current?.waitForFreshFrame(), setAppLaunch)
  }
  const reconnectTimer = useRef<number | null>(null)
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'live' | 'offline'>('connecting')
  useEffect(() => { onLiveChange?.(connection === 'live' && !carplayPaused) }, [connection, carplayPaused, onLiveChange])
  useEffect(() => { trace('player.connection', { connection, paused: carplayPaused }) }, [connection, carplayPaused])
  useEffect(() => { trace('player.presentation', { view: visibleView, fullCarPlay, mapExpanded }) }, [visibleView, fullCarPlay, mapExpanded])
  const [error, setError] = useState('')
  useEffect(() => { if (error) trace('player.error', { message: error }) }, [error])
  const [vehicle, setVehicle] = useState<VehicleUiSnapshot | null>(null)
  const [speed, setSpeed] = useState<SpeedReading>(EMPTY_SPEED)
  const speedReader = useRef<SpeedReader | null>(null)
  const speedView = mapVisible && !fullCarPlay && visibleView === 'map'
  const speedLive = !carplayPaused && connection === 'live'
  const speedSource = vehicle?.navigation?.active ? navigationApp(vehicle.navigation.sourceName) : 'inactive'
  const readSpeed = speedView && speedLive && speedSource === 'google-maps'
  useEffect(() => {
    trace('speed.ocr.state', { speedView, speedLive, speedSource })
  }, [speedView, speedLive, speedSource])
  useEffect(() => {
    if (!readSpeed) return
    const reader = new SpeedReader(setSpeed)
    speedReader.current = reader
    return () => {
      speedReader.current = null
      reader.reset()
    }
  }, [readSpeed])
  const mapAvailabilityOutput = useRef(onMapAvailable)
  mapAvailabilityOutput.current = onMapAvailable

  const resetApp = useCallback(() => appLauncher.current?.cancel(), [])
  const launchApp = useCallback((app: CarPlayApp) => appLauncher.current?.open(app), [])

  useEffect(() => {
    // Internet mode intentionally stops the host. Keep the menu and mode poll
    // alive without opening a new local bridge to a stopped service every 500 ms.
    if (carplayPaused) {
      setConnection('offline')
      setVehicle(null)
      setError('')
      return
    }
    if (!mapCanvas.current || !mainCanvas.current) return

    let stopped = false
    let retryDelay = 500
    const send = (message: ClientMessage) => {
      if (socket.current?.readyState === WebSocket.OPEN) {
        socket.current.send(JSON.stringify(message))
      }
    }
    const requestKeyframe = () => send({ type: 'keyframe' })
    const mapAvailability = new MapFeedAvailability(available => mapAvailabilityOutput.current?.(available))
    const mapVideo = new PlayPortVideo(
      mapCanvas.current,
      () => {
        mapAvailability.frame()
        if (!fullCarPlayRef.current) setConnection('live')
      },
      setError,
      requestKeyframe,
      () => !fullCarPlayRef.current
    )
    const mainVideo = new PlayPortVideo(
      mainCanvas.current,
      frame => {
        if (fullCarPlayRef.current) setConnection('live')
        appLauncher.current?.frame()
        if (sessionActive.current) speedReader.current?.frame(frame)
      },
      setError,
      requestKeyframe
    )
    mainPlayer.current = mainVideo
    const audio = new PlayPortAudio(setError)

    const open = () => {
      if (stopped) return
      setConnection('connecting')
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
      const next = new WebSocket(`${scheme}://${location.host}/playport?client=${diagnosticPageId}`)
      trace('player.socket.opening')
      next.binaryType = 'arraybuffer'
      socket.current = next

      next.addEventListener('open', () => {
        if (stopped) return
        trace('player.socket.open')
        setConnection('connected')
        requestKeyframe()
      })
      next.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => {
        if (stopped) return
        if (typeof event.data === 'string') {
          try {
            const message = JSON.parse(event.data) as ServerMessage
            trace('player.control', message)
            if (message.type === 'locationDemo') demoReply.current?.(message.message ?? 'unavailable')
            if (message.type === 'appLaunch' && message.appLaunch) appLauncher.current?.reply(message.appLaunch)
            if (message.vehicle) setVehicle(message.vehicle)
            if (message.type === 'hello' || message.type === 'session') {
              // A local socket can open even while the upstream host is down.
              retryDelay = 500
              sessionActive.current = message.sessionActive === true
              mapAvailability.session(sessionActive.current)
              if (!sessionActive.current) { speedReader.current?.reset(); resetApp(); cancelTouch() }
              else {
                const app = appForView(currentView.current)
                if (app) launchApp(app)
              }
            }
            if (message.type === 'session') {
              setConnection(message.sessionActive ? 'connected' : 'offline')
            }
            if (message.type === 'bridge' && message.sessionActive === false) {
              sessionActive.current = false
              speedReader.current?.reset()
              cancelTouch()
              mapAvailability.session(false)
              resetApp()
              setError(message.message || 'PlayPort is unavailable')
            }
          } catch {}
          return
        }

        const message = parseWireMessage(event.data)
        if (!message) { trace('player.invalid-wire', { bytes: event.data.byteLength }); return }
        trace('player.wire', { kind: message.kind, streamType: message.streamType,
          bytes: event.data.byteLength, keyframe: message.kind === 'video-frame' ? message.keyframe : undefined })
        switch (message.kind) {
          case 'screen-active':
            if (message.streamType === MAP_SCREEN_STREAM) mapAvailability.stream(message.active)
            if (message.streamType === MAIN_SCREEN_STREAM && !message.active) speedReader.current?.reset()
            break
          case 'video-config':
            if (message.streamType === MAP_SCREEN_STREAM) mapVideo.configure(message)
            else if (message.streamType === MAIN_SCREEN_STREAM) mainVideo.configure(message)
            break
          case 'video-frame':
            if (message.streamType === MAP_SCREEN_STREAM) mapVideo.push(message)
            else if (message.streamType === MAIN_SCREEN_STREAM) mainVideo.push(message)
            break
          case 'audio-config':
            if (!native) audio.configure(message)
            break
          case 'audio-packet':
            if (!native) audio.push(message)
            break
          case 'audio-stopped':
            audio.stop(message.streamType)
            break
          default:
            break
        }
      })
      next.addEventListener('close', (event) => {
        trace('player.socket.closed', { code: event.code, reason: event.reason, retryDelay })
        if (socket.current === next) socket.current = null
        if (stopped) return
        sessionActive.current = false
        speedReader.current?.reset()
        cancelTouch()
        mapAvailability.session(false)
        resetApp()
        setConnection('offline')
        reconnectTimer.current = window.setTimeout(open, retryDelay)
        retryDelay = Math.min(5_000, retryDelay * 2)
      })
      next.addEventListener('error', () => { trace('player.socket.error'); next.close() })
    }

    const unlockAudio = () => void audio.unlock().catch(() => undefined)
    if (!native) window.addEventListener('pointerdown', unlockAudio, { once: true })
    open()

    return () => {
      stopped = true
      sessionActive.current = false
      cancelTouch()
      pinch.current.reset()
      doubleTap.current.reset()
      mapAvailability.session(false)
      window.removeEventListener('pointerdown', unlockAudio)
      if (reconnectTimer.current !== null) window.clearTimeout(reconnectTimer.current)
      appLauncher.current?.cancel()
      socket.current?.close()
      socket.current = null
      mapVideo.close()
      mainPlayer.current = null
      mainVideo.close()
      audio.close()
    }
  }, [launchApp, resetApp, native, cancelTouch, carplayPaused])

  // A test belongs to one local socket. Never re-arm it after a kiosk reload or a reconnect.
  useEffect(() => {
    if (!demoActive || !onDemoStatus) return
    const client = socket.current
    if (!client || client.readyState !== WebSocket.OPEN || !sessionActive.current || carplayPaused) {
      onDemoStatus('unavailable')
      return
    }
    let lastReply = performance.now()
    demoReply.current = status => {
      lastReply = performance.now()
      onDemoStatus(status)
    }
    const disconnected = () => onDemoStatus('disconnected')
    const stop = () => {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'locationDemoStop' }))
    }
    const leave = () => { stop(); disconnected() }
    client.addEventListener('close', disconnected)
    window.addEventListener('pagehide', leave)
    client.send(JSON.stringify({ type: 'locationDemoStart' }))
    const timer = window.setInterval(() => {
      if (client.readyState !== WebSocket.OPEN || performance.now() - lastReply >= 7_000) {
        leave()
        return
      }
      client.send(JSON.stringify({ type: 'locationDemoPulse' }))
    }, 1_500)
    return () => {
      window.clearInterval(timer)
      client.removeEventListener('close', disconnected)
      window.removeEventListener('pagehide', leave)
      demoReply.current = null
      stop()
    }
  }, [demoActive, onDemoStatus, carplayPaused])

  const send = (message: ClientMessage) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message))
  }

  const nativeKey = (key: 'home' | 'back') => {
    resetApp()
    const knob = { select: false, home: false, back: false, x: 0, y: 0, wheel: 0 }
    send({ type: 'knob', knob: { ...knob, [key]: true } })
    send({ type: 'knob', knob })
  }

  useEffect(() => {
    const app = appForView(view)
    if (app) launchApp(app)
    return () => {
      // Keep the prepared main screen alive while the map covers it.
      cancelTouch()
    }
  }, [view, launchApp, resetApp, cancelTouch])

  const sendTouch = (event: React.PointerEvent<HTMLCanvasElement>, down: boolean) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0) return
    const contact: TouchContact = {
      id: 0,
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
      down
    }
    if (down && pendingTouch.current) pendingTouch.current.last = contact
    else {
      send({ type: 'touch', contacts: [contact] })
      nativeTouchStarted.current = down
    }
  }

  const releaseTouch = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointer.current !== event.pointerId) return
    event.preventDefault()
    flushTouch()
    sendTouch(event, false)
    activePointer.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  const finishPinch = (event: React.PointerEvent<HTMLElement>, cancelled = false) => {
    const consumed = pinch.current.isMultitouch
    const bounds = event.currentTarget.getBoundingClientRect()
    let collapse = false
    if (cancelled || consumed) doubleTap.current.reset()
    else if (mapPinchEnabled && mapPinchExpanded) {
      collapse = doubleTap.current.end(event.pointerId, (event.clientX - bounds.left) / bounds.width,
        (event.clientY - bounds.top) / bounds.width, event.timeStamp)
    }
    const expanded = pinch.current.end(event.pointerId, cancelled)
    if (consumed || collapse) { event.preventDefault(); event.stopPropagation() }
    if (collapse) onMapPinch?.(false)
    else if (expanded !== null) onMapPinch?.(expanded)
  }

  return (
    <main className="playport-surface" data-view={visibleView}
      data-native={native} data-bigmap-default-mode={bigmapDefaultMode}
      data-map-pinch-enabled={mapPinchEnabled}
      onPointerDownCapture={event => {
        if (!mapPinchEnabled || event.pointerType !== 'touch' ||
            (event.target !== event.currentTarget && !(event.target instanceof HTMLCanvasElement))) return
        const bounds = event.currentTarget.getBoundingClientRect()
        pinch.current.start(event.pointerId, (event.clientX - bounds.left) / bounds.width,
          (event.clientY - bounds.top) / bounds.width, mapPinchExpanded)
        if (pinch.current.isMultitouch) {
          doubleTap.current.reset()
          cancelTouch()
          event.preventDefault()
          event.stopPropagation()
          for (const id of pinch.current.pointerIds) event.currentTarget.setPointerCapture(id)
        } else {
          if (mapPinchExpanded) doubleTap.current.start(event.pointerId, (event.clientX - bounds.left) / bounds.width,
            (event.clientY - bounds.top) / bounds.width, event.timeStamp)
          event.currentTarget.setPointerCapture(event.pointerId)
        }
      }}
      onPointerMoveCapture={event => {
        const bounds = event.currentTarget.getBoundingClientRect()
        pinch.current.move(event.pointerId, (event.clientX - bounds.left) / bounds.width,
          (event.clientY - bounds.top) / bounds.width)
        doubleTap.current.move(event.pointerId, (event.clientX - bounds.left) / bounds.width,
          (event.clientY - bounds.top) / bounds.width)
        if (pinch.current.isMultitouch) { event.preventDefault(); event.stopPropagation() }
      }}
      onPointerUpCapture={event => finishPinch(event)}
      onPointerCancelCapture={event => finishPinch(event, true)}
      data-app-ready={appLaunch.state === 'displaying' && appLaunch.app === appForView(visibleView)} aria-label={fullCarPlay ? 'Full native CarPlay' : 'CarPlay map dashboard'}>
      <canvas ref={mapCanvas} className="playport-map" width={1024} height={1024} />
      <canvas ref={mainCanvas} className="playport-main" width={1024} height={1024}
        aria-label="Interactive CarPlay main screen"
        onPointerDown={event => {
          if ((!fullCarPlay && (appLaunch.state !== 'displaying' || appLaunch.app !== appForView(visibleView))) ||
              !sessionActive.current || event.button !== 0 || activePointer.current !== null) return
          event.preventDefault()
          activePointer.current = event.pointerId
          event.currentTarget.setPointerCapture(event.pointerId)
          if (mapPinchEnabled && event.pointerType === 'touch') {
            const bounds = event.currentTarget.getBoundingClientRect()
            const contact: TouchContact = { id: 0, down: true,
              x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
              y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) }
            pendingTouch.current = { first: contact, last: contact }
            // Wait briefly for the second finger; an ordinary tap still sends
            // its down/up pair immediately on release, without waiting here.
            touchTimer.current = window.setTimeout(flushTouch, 160)
          } else sendTouch(event, true)
        }}
        onPointerMove={event => {
          if (activePointer.current !== event.pointerId) return
          event.preventDefault()
          sendTouch(event, true)
        }}
        onPointerUp={releaseTouch} onPointerCancel={cancelTouch} onLostPointerCapture={cancelTouch}
      />
      <div className="playport-vignette" />
      {!fullCarPlay && visibleView !== 'map' && appLaunch.state !== 'displaying' && connection === 'live' && (
        <div className="playport-app-status" role="status">
          <strong>{appLaunch.state === 'error' ? 'Could not open app' :
            `Opening ${visibleView === 'phone' ? 'Phone' : 'YouTube Music'}…`}</strong>
          {appLaunch.message && <span>{appLaunch.message}</span>}
          {appLaunch.state === 'error' && <button type="button" onClick={() => launchApp(appForView(visibleView)!)}>Try again</button>}
        </div>
      )}


      {native && <nav className="native-controls" aria-label="Native CarPlay controls">
        <button type="button" onClick={() => nativeKey('home')}>CarPlay Home</button>
        <button type="button" onClick={() => nativeKey('back')}>Back</button>
      </nav>}
      {!fullCarPlay && visibleView === 'map' && <Guidance navigation={vehicle?.navigation} />}
      {!fullCarPlay && visibleView === 'map' && connection === 'live' && <NavigationTrip navigation={vehicle?.navigation} />}
      {readSpeed && speed.unit && (speed.current != null || speed.limit != null) && (
        <aside className="map-speed" aria-label="Google Maps speed">
          {speed.limit != null && <span className="map-limit" aria-label={`Speed limit ${speed.limit} ${speed.unit}`}>
            <small>LIMIT</small><strong>{speed.limit}</strong>
          </span>}
          {speed.current != null && <span aria-label={`Current speed ${speed.current} ${speed.unit}`}>
            <strong>{speed.current}</strong><small>{speed.unit}</small>
          </span>}
        </aside>
      )}
      {(carplayPaused || connection !== 'live') && (
        <div className="playport-connection" role="status">
          <strong>{carplayPaused ? 'Internet mode' : connection === 'connecting' ? 'Connecting to CarPlay' : 'Waiting for iPhone'}</strong>
          {carplayPaused ? <span>CarPlay is paused. Choose CarPlay mode in Settings → Developer.</span> : error && <span>Reconnecting to CarPlay…</span>}
        </div>
      )}
    </main>
  )
}

function Guidance({ navigation }: { navigation?: NavigationViewState }): React.JSX.Element | null {
  if (!navigation?.active) return null
  const instruction = navigation.maneuver?.description || navigation.maneuver?.roadName || navigation.currentRoad
  const distance = formatDistance(
    navigation.distanceToManeuverText,
    navigation.distanceToManeuverUnit,
    navigation.distanceToManeuverMeters
  )
  if (!instruction && !distance) return null
  return (
    <aside className="playport-guidance">
      <span className="playport-maneuver" aria-hidden="true">
        <ManeuverIcon type={navigation.maneuver?.type} />
      </span>
      <span>
        <strong>{distance}</strong>
        <span>{instruction}</span>
      </span>
    </aside>
  )
}

function formatDistance(textValue?: string, unit?: number, meters?: number): string {
  const text = textValue?.trim()
  if (text) {
    if (/[a-z]/i.test(text)) return text
    const suffix = ['km', 'mi', 'm', 'yd', 'ft'][unit ?? -1]
    return suffix ? `${text} ${suffix}` : text
  }
  if (meters == null) return ''
  return meters < 1_000 ? `${Math.round(meters)} m` : `${(meters / 1_000).toFixed(1)} km`
}
