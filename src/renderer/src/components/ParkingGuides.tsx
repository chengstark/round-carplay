import { DEFAULT_GUIDES, GUIDE_ROWS, guideGeometry } from '../../../shared/cameraGuides'

// Every color follows the same two straight rails. Derive the intersections
// from the endpoints so the angle cannot change at a crossbar.
function section(left: (y: number) => number, top: number, bottom: number): string {
  const a = left(top)
  const b = left(bottom)
  return `M ${a} ${top} L ${b} ${bottom} H ${1000 - b} L ${1000 - a} ${top}`
}

const colors = ['#38d05b', '#ffd43b', '#ef3f3f']
const defaultGeometry = guideGeometry(DEFAULT_GUIDES, 16 / 9)

/**
 * Adjustable parking guides shared by the USB backup-camera views.
 * These are visual distance references only; they intentionally do not move
 * with steering input. The viewBox keeps the geometry proportional at every
 * display size while pointer-events:none leaves camera controls tappable.
 */
export default function ParkingGuides({ geometry = defaultGeometry }: {
  geometry?: ReturnType<typeof guideGeometry>
}): React.JSX.Element {
  const segments = colors.map((color, i) => ({
    color, path: section(geometry.left, GUIDE_ROWS[i], GUIDE_ROWS[i + 1])
  }))
  return (
    <svg
      viewBox="0 0 1000 1000"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 2,
        width: '100%',
        height: '100%',
        pointerEvents: 'none'
      }}
    >
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d={segments.map(segment => segment.path).join(' ')}
          stroke="rgba(0,0,0,0.42)" strokeWidth="14" />
        {segments.map(({ color, path }, index) => (
          <path
            key={`guide-${index}`}
            d={path}
            stroke={color}
            strokeWidth="6"
            opacity="0.68"
          />
        ))}
      </g>
    </svg>
  )
}
