import React from 'react'
import { maneuverSymbol } from '../playport/navigation'

// Solid arrowheads stay legible when the entire badge is only 48 pixels wide.
const arrows = {
  straight: { shaft: 'M16 27V11', head: 'translate(16 3)' },
  turn: { shaft: 'M6 27V18Q6 11 13 11H22', head: 'translate(28 11) rotate(90)' },
  slight: { shaft: 'M8 27V21Q8 18 11 15L20 6', head: 'translate(22 4) rotate(45)' },
  sharp: { shaft: 'M6 27V11Q6 1 13 8L22 17', head: 'translate(26 21) rotate(135)' },
  'u-turn': { shaft: 'M24 27V13a8 8 0 0 0-16 0v6', head: 'translate(8 26) rotate(180) scale(.84)' }
}

function symbol(icon: ReturnType<typeof maneuverSymbol>) {
  if (icon === 'arrival') return (
    <>
      <path d="M7 28V5" strokeWidth="4" />
      <path d="M7 5H26V19H7Z" fill="none" strokeWidth="2.5" />
      <path d="M7 5h6.33v7H7zM13.33 12h6.34v7h-6.34zM19.67 5H26v7h-6.33z" stroke="none" />
    </>
  )
  if (icon === 'roundabout') return (
    // Generic junction, without guessing an exit angle.
    <g>
      {[0, 120, 240].map(angle => (
        <g key={angle} transform={`rotate(${angle} 16 16)`}>
          <path d="M16 5a11 11 0 0 1 10.2 7" fill="none" strokeWidth="3.8" />
          <path d="M27 17 21 12 30 9Z" strokeWidth="1.3" />
        </g>
      ))}
    </g>
  )

  const arrow = icon === 'straight' || icon === 'u-turn' ? arrows[icon]
    : icon.startsWith('slight') ? arrows.slight
    : icon.startsWith('sharp') ? arrows.sharp : arrows.turn
  return (
    <g transform={icon.endsWith('left') ? 'translate(32 0) scale(-1 1)' : undefined}>
      <path d={arrow.shaft} fill="none" strokeWidth="4.8" />
      <path d="M0 0 8 9H-8Z" strokeWidth="1.8" transform={arrow.head} />
    </g>
  )
}

export default function ManeuverIcon({ type }: { type?: number }): React.JSX.Element {
  return (
    <svg viewBox="0 0 32 32" fill="currentColor" stroke="currentColor" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true">
      {symbol(maneuverSymbol(type))}
    </svg>
  )
}
