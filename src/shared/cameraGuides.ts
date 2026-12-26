// Width is the near crossbar's percentage of the image. Angle is each
// rail's inward tilt from vertical, in degrees on the displayed image.
export const DEFAULT_GUIDES = { width: 64, angle: 41.5 }
export type CameraGuides = typeof DEFAULT_GUIDES
export const GUIDE_WIDTH = { min: 28, max: 94, step: 1 }
export const GUIDE_ANGLE_STEP = 0.5

export function cameraGuides(saved?: Partial<CameraGuides>): CameraGuides {
  const width = saved?.width
  const angle = saved?.angle
  return {
    width: typeof width === 'number' && Number.isFinite(width)
      ? Math.max(GUIDE_WIDTH.min, Math.min(GUIDE_WIDTH.max, Math.round(width))) : DEFAULT_GUIDES.width,
    angle: typeof angle === 'number' && Number.isFinite(angle)
      ? Math.max(0, Math.min(89, Math.round(angle / GUIDE_ANGLE_STEP) * GUIDE_ANGLE_STEP)) : DEFAULT_GUIDES.angle
  }
}

// The SVG uses 1000 units per axis, stretched over the actual video rectangle.
// Leave at least 8% between the far ends, even for narrow or rotated feeds.
export const GUIDE_ROWS = [390, 555, 720, 880] as const
const span = GUIDE_ROWS[3] - GUIDE_ROWS[0]

export function guideGeometry({ width, angle }: CameraGuides, aspect: number) {
  const ratio = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9
  const halfWidth = width * 5
  const limit = Math.atan((halfWidth - 40) * ratio / span) * 180 / Math.PI
  const maxAngle = Math.floor(limit / GUIDE_ANGLE_STEP) * GUIDE_ANGLE_STEP
  const tilt = Math.min(maxAngle, angle)
  const slope = Math.tan(tilt * Math.PI / 180) / ratio
  const left = (y: number) => 500 - halfWidth + (GUIDE_ROWS[3] - y) * slope
  return { left, maxAngle, angle: tilt }
}
