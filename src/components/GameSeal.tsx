import type { ReactNode } from 'react'

/** One stamped rim for the finish badge, team initials and player choices. */
export function SealFace({ children }: { children?: ReactNode }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="47" stroke="currentColor" strokeWidth="5" strokeDasharray="2 3" fill="none" />
      <circle cx="50" cy="50" r="45" fill="currentColor" />
      <circle cx="50" cy="50" r="40" stroke="#382012" strokeWidth="1.6" fill="none" />
      {children}
    </svg>
  )
}

export function InitialSeal({ name }: { name: string }) {
  return (
    <span className="ti-medal" aria-hidden="true">
      <SealFace />
      <span>{Array.from(name.trim())[0]?.toUpperCase()}</span>
    </span>
  )
}

export function PlayerSeal({ solo = false }: { solo?: boolean }) {
  return (
    <span className="ti-medal" aria-hidden="true">
      <SealFace>
        <g fill="#382012">
          {solo ? (
            <>
              <circle cx="50" cy="38" r="12"/>
              <path d="M28 70a22 18 0 0 1 44 0Z"/>
            </>
          ) : (
            <>
              <circle cx="29" cy="44" r="7"/><circle cx="71" cy="44" r="7"/>
              <path d="M19 64q1-12 15-10l3 2q-7 3-8 10H20ZM81 64q-1-12-15-10l-3 2q7 3 8 10H80Z"/>
              <circle cx="50" cy="37" r="10"/>
              <path d="M33 69a17 16 0 0 1 34 0Z"/>
            </>
          )}
        </g>
      </SealFace>
    </span>
  )
}
