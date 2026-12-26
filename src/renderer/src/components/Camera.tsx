import { useEffect, useRef, useState } from 'react'
import RestartAltRoundedIcon from '@mui/icons-material/RestartAltRounded'
import type { ExtraConfig } from '../../../main/Globals'
import {
  cameraPicture, NEUTRAL_PICTURE, PICTURE_RANGES, pictureFilter, type CameraPicture
} from '../../../shared/cameraPicture'
import {
  cameraGuides, DEFAULT_GUIDES, GUIDE_ANGLE_STEP, GUIDE_WIDTH, guideGeometry, type CameraGuides
} from '../../../shared/cameraGuides'
import { useCarplayStore } from '../store/store'
import UsbCamera from './UsbCamera'
import CameraDrawer from './CameraDrawer'
import './Camera.css'

interface CameraProps { settings: ExtraConfig | null; showAdjustments: boolean }
type Adjustments = { cameraPicture: CameraPicture; cameraGuides: CameraGuides }

export default function Camera({ settings, showAdjustments }: CameraProps) {
  const [pictureKey, setPictureKey] = useState<keyof CameraPicture>('brightness')
  const [guideKey, setGuideKey] = useState<keyof CameraGuides>('width')
  const [guidesTab, setGuidesTab] = useState(false)
  const [aspect, setAspect] = useState(16 / 9)
  const [preview, setPreview] = useState<Adjustments | null>(null)
  const [failed, setFailed] = useState(false)
  const picture = preview?.cameraPicture ?? cameraPicture(settings?.cameraPicture)
  const guides = preview?.cameraGuides ?? cameraGuides(settings?.cameraGuides)
  const geometry = guideGeometry(guides, aspect)
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef<Adjustments | null>(null)

  // Preview every movement, but write only the final values after a drag.
  // A quick exit must also flush the last change, using the latest config.
  function save() {
    if (pending.current === null) return
    clearTimeout(pending.current)
    pending.current = null
    const next = latest.current
    const current = useCarplayStore.getState().settings
    if (!current || !next) return
    void window.carplay.settings.save({ ...current, ...next }).then(() => {
      // The settings broadcast updates the store before the acknowledgement.
      if (latest.current === next) setPreview(null)
    }).catch(() => {
      if (latest.current === next) setFailed(true)
    })
  }
  useEffect(() => save, [])

  function adjust(nextPicture: CameraPicture, nextGuides: CameraGuides) {
    const next = { cameraPicture: nextPicture, cameraGuides: nextGuides }
    setFailed(false)
    latest.current = next
    setPreview(next)
    if (pending.current !== null) clearTimeout(pending.current)
    pending.current = setTimeout(save, 300)
  }

  const guideRanges = {
    width: { ...GUIDE_WIDTH, label: 'Width' },
    angle: { min: 0, max: geometry.maxAngle, step: GUIDE_ANGLE_STEP, label: 'Angle' }
  }
  const { min, max, label, step } = guidesTab ? guideRanges[guideKey] : { ...PICTURE_RANGES[pictureKey], step: 5 }
  const isAngle = guidesTab && guideKey === 'angle'
  const value = isAngle ? geometry.angle : guidesTab ? guides.width : picture[pictureKey]
  const readout = value + (isAngle ? '°' : '%')

  return <>
    <UsbCamera
      deviceId={settings?.camera ?? ''}
      rotation={settings?.cameraRotation ?? 0}
      resolution={settings?.cameraResolution ?? '1280x720'}
      horizontalFlip={settings?.cameraHorizontalFlip ?? false}
      verticalFlip={settings?.cameraVerticalFlip ?? false}
      filter={pictureFilter(picture)}
      geometry={geometry}
      onGuideAspect={setAspect}
      showControls={false}
    />
    {settings && showAdjustments && (
      <CameraDrawer onClose={save}>
        <div className="camera-groups">
          <button type="button" aria-pressed={!guidesTab} onClick={() => setGuidesTab(false)}>Picture</button>
          <button type="button" aria-pressed={guidesTab} onClick={() => setGuidesTab(true)}>Guides</button>
        </div>
        <div className="camera-picture-options">
          {guidesTab ? (Object.keys(guideRanges) as Array<keyof CameraGuides>).map(key => (
            <button key={key} type="button" aria-pressed={guideKey === key}
              onClick={() => setGuideKey(key)}>{guideRanges[key].label}</button>
          )) : (Object.keys(PICTURE_RANGES) as Array<keyof CameraPicture>).map(key => (
            <button key={key} type="button" aria-pressed={pictureKey === key}
              onClick={() => setPictureKey(key)}>{PICTURE_RANGES[key].label}</button>
          ))}
        </div>
        <div className="camera-picture-level">
          <input type="range" aria-label={`${guidesTab ? 'Guide' : 'Camera'} ${label.toLowerCase()}`}
            min={min} max={max} step={step} value={value} aria-valuetext={readout}
            onChange={event => {
              const level = event.currentTarget.valueAsNumber
              if (guidesTab) adjust(picture, { ...guides, [guideKey]: level })
              else adjust({ ...picture, [pictureKey]: level }, guides)
            }}
            onPointerUp={save} onBlur={save} />
          <output>{readout}</output>
          <button type="button" aria-label={guidesTab ? 'Reset parking guides' : 'Reset camera picture'}
            onClick={() => {
              if (guidesTab) adjust(picture, DEFAULT_GUIDES)
              else adjust(NEUTRAL_PICTURE, guides)
              save()
            }}>
            <RestartAltRoundedIcon />
          </button>
        </div>
        {failed && <button className="camera-picture-retry" type="button"
          onClick={() => { adjust(picture, guides); save() }}>Save failed · Retry</button>}
      </CameraDrawer>
    )}
  </>
}
