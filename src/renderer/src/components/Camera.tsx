import { useEffect, useRef, useState } from 'react'
import RestartAltRoundedIcon from '@mui/icons-material/RestartAltRounded'
import type { ExtraConfig } from '../../../main/Globals'
import {
  cameraPicture, NEUTRAL_PICTURE, PICTURE_RANGES, pictureFilter, type CameraPicture
} from '../../../shared/cameraPicture'
import { useCarplayStore } from '../store/store'
import UsbCamera from './UsbCamera'
import './Camera.css'

interface CameraProps { settings: ExtraConfig | null; showAdjustments: boolean }
type Adjustment = keyof CameraPicture

export default function Camera({ settings, showAdjustments }: CameraProps) {
  const [selected, setSelected] = useState<Adjustment>('brightness')
  const [preview, setPreview] = useState<CameraPicture | null>(null)
  const [failed, setFailed] = useState(false)
  const picture = preview ?? cameraPicture(settings?.cameraPicture)
  const { min, max, label } = PICTURE_RANGES[selected]
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef<CameraPicture | null>(null)

  // Preview every movement, but write only the final values after a drag.
  // A quick exit must also flush the last change, using the latest config.
  function save() {
    if (pending.current === null) return
    clearTimeout(pending.current)
    pending.current = null
    const next = latest.current
    const current = useCarplayStore.getState().settings
    if (!current || !next) return
    void window.carplay.settings.save({ ...current, cameraPicture: next }).then(() => {
      // The settings broadcast updates the store before the acknowledgement.
      if (latest.current === next) setPreview(null)
    }).catch(() => {
      if (latest.current === next) setFailed(true)
    })
  }
  useEffect(() => save, [])

  function adjust(next: CameraPicture) {
    setFailed(false)
    latest.current = next
    setPreview(next)
    if (pending.current !== null) clearTimeout(pending.current)
    pending.current = setTimeout(save, 300)
  }

  return <>
    <UsbCamera
      deviceId={settings?.camera ?? ''}
      rotation={settings?.cameraRotation ?? 0}
      resolution={settings?.cameraResolution ?? '1280x720'}
      horizontalFlip={settings?.cameraHorizontalFlip ?? false}
      verticalFlip={settings?.cameraVerticalFlip ?? false}
      filter={pictureFilter(picture)}
      showControls={false}
    />
    {settings && showAdjustments && (
      <section className="camera-picture" aria-label="Camera picture">
        <div className="camera-picture-options">
          {(Object.keys(PICTURE_RANGES) as Adjustment[]).map(key => (
            <button key={key} type="button" aria-pressed={selected === key}
              onClick={() => setSelected(key)}>{PICTURE_RANGES[key].label}</button>
          ))}
        </div>
        <div className="camera-picture-level">
          <input type="range" aria-label={`Camera ${label.toLowerCase()}`}
            min={min} max={max} step={5} value={picture[selected]}
            aria-valuetext={picture[selected] + '%'}
            onChange={event => adjust({ ...picture, [selected]: event.currentTarget.valueAsNumber })}
            onPointerUp={save} onBlur={save} />
          <output>{picture[selected]}%</output>
          <button type="button" aria-label="Reset camera picture" title="Reset all three adjustments"
            onClick={() => { adjust({ ...NEUTRAL_PICTURE }); save() }}>
            <RestartAltRoundedIcon />
          </button>
        </div>
        {failed && <button className="camera-picture-retry" type="button"
          onClick={() => { adjust({ ...picture }); save() }}>Save failed · Retry</button>}
      </section>
    )}
  </>
}
