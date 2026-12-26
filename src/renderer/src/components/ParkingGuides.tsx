// Every color follows the same two straight rails. Derive the intersections
// from the endpoints so the angle cannot change at a crossbar.
function section(top: number, bottom: number): string {
  const left = (y: number) => 425 - (y - 390) / 2
  const a = left(top)
  const b = left(bottom)
  return `M ${a} ${top} L ${b} ${bottom} H ${1000 - b} L ${1000 - a} ${top}`
}

const GUIDE_SEGMENTS = [
  { color: '#38d05b', path: section(390, 555) },
  { color: '#ffd43b', path: section(555, 720) },
  { color: '#ef3f3f', path: section(720, 880) }
]

/**
 * Fixed parking guides shared by the USB backup-camera views.
 * These are visual distance references only; they intentionally do not move
 * with steering input. The viewBox keeps the geometry proportional at every
 * display size while pointer-events:none leaves camera controls tappable.
 */
export default function ParkingGuides(): React.JSX.Element {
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
        <path d={GUIDE_SEGMENTS.map(segment => segment.path).join(' ')}
          stroke="rgba(0,0,0,0.42)" strokeWidth="14" />
        {GUIDE_SEGMENTS.map(({ color, path }, index) => (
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
