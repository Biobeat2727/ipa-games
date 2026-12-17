import { useState } from 'react'
import type { ScoreSnapshot } from '../lib/types'
import { placesByScore } from '../lib/standings'
import { VENMO_HANDLE, venmoUrl } from '../lib/branding'
import FeedbackForm from './FeedbackForm'
import MailingListSignup from './MailingListSignup'
import ScoreHistoryChart, { getTeamColor } from './ScoreHistoryChart'
import { VenueFooter } from './TipJar'
import { SealFace } from './GameSeal'
import Wordmark from './Wordmark'
import './PlayerResults.css'

type Row = { id: string; name: string; score: number }
interface Props {
  roomId?: string
  team?: Pick<Row, 'id' | 'name'> | null
  scores: Row[]
  history?: ScoreSnapshot[]
  onLeave: () => void
  leaving: boolean
  error?: string | null
}

function ordinal(n: number) {
  const last = n % 100
  return n + (last >= 11 && last <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'))
}

// The final totals can arrive before the host's last history write.
// Never mutate the room, double-plot Final Tap, or invent earlier scores.
function chartSteps(history: ScoreSnapshot[], rows: Row[]) {
  const last = history[history.length - 1]
  const before = last && /^(final|final tap)$/i.test(last.label) ? history.slice(0, -1) : history
  if (!before.length) return []
  return [...before, { label: 'Final Tap', scores: rows.map(t => ({ team_id: t.id, score: t.score })) }]
}

function PlaceSeal({ place, tied }: { place: number; tied: boolean }) {
  return <div className="rr-seal" style={place > 9 ? { letterSpacing: '-0.04em' } : undefined}>
    <SealFace>
      <path d="M50 14l2.3 4.8 5.2.7-3.8 3.6.9 5.1-4.6-2.4-4.6 2.4.9-5.1-3.8-3.6 5.2-.7z" fill="#382012" />
    </SealFace>
    <div><strong>{ordinal(place)}</strong><span>{tied ? 'Tie' : 'Place'}</span></div>
  </div>
}

export default function PlayerResults({ roomId, team, scores, history = [], onLeave, leaving, error }: Props) {
  const storageKey = 'results-view:' + roomId
  const [board, setBoard] = useState(() => {
    try { return !!roomId && sessionStorage.getItem(storageKey) === 'standings' }
    catch { return false }
  })
  const [choice, setChoice] = useState<string | null | undefined>()
  const rows = [...scores].sort((a, b) => b.score - a.score)
  const winner = rows[0]
  const mine = rows.find(t => t.id === team?.id)
  const hero = mine ?? winner
  const rank = placesByScore(rows.map(t => t.score))
  const tied = rows.filter(t => t.score === hero.score).length > 1
  const topTie = winner.score === rows[1]?.score
  const ids = rows.map(t => t.id)
  const focus = choice === undefined ? hero : rows.find(t => t.id === choice)
  const steps = chartSteps(history, rows)
  function switchTo(showBoard: boolean) {
    setBoard(showBoard)
    try {
      if (roomId) sessionStorage.setItem(storageKey, showBoard ? 'standings' : 'graph')
    } catch { /* In private mode this choice still lives in the component. */ }
  }

  return <main className="rr">
    <div className="rr-wrap">
      <header className="rr-mast">
        <Wordmark className="h-12" />
        <span>Final results</span>
        <button disabled={leaving} onClick={onLeave}>{leaving ? 'Leaving…' : 'Leave'}</button>
      </header>
      {error && <p role="alert">{error}</p>}
      <section className="rr-hero" aria-label={mine ? 'Your result' : 'Winning team'}>
        <PlaceSeal place={rank(hero.score)} tied={tied} />
        <div>
          <p>{hero.score === winner.score ? (topTie ? 'Tied for first' : mine ? 'Champions!' : 'Winning team') : 'Your team'}</p>
          <h1>{hero.name}</h1>
          <b>{hero.score.toLocaleString()} pts</b>
        </div>
      </section>
      {hero.score !== winner.score && <p className="rr-champ">
        {topTie ? 'Tied for first' : 'Winner'} <strong>{rows.filter(t => t.score === winner.score).map(t => t.name).join(' & ')}</strong>
      </p>}

      <div className="rr-switch" role="group" aria-label="Choose results view">
        <button aria-pressed={!board} onClick={() => switchTo(false)}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 17l6-8 5 5 7-10M3 21h18"/></svg>
          Score graph
        </button>
        <button aria-pressed={board} onClick={() => switchTo(true)}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 20V10h6v10m0 0V4h6v16m0 0v-7h6v7H3"/></svg>
          Standings
        </button>
      </div>
      <div className="rr-panel">
        {board && <ol className="rr-list" aria-label="Final standings" tabIndex={0}>
          {rows.map(t => <li key={t.id} className={mine?.id === t.id ? 'is-mine' : ''}>
            <span>{ordinal(rank(t.score))}</span>
            <i style={{ background: getTeamColor(t.id, ids) }} />
            <strong>{t.name}{t.id === mine?.id && <em> (you)</em>}</strong>
            <b>{t.score.toLocaleString()}</b>
          </li>)}
        </ol>}
        <div hidden={board}>
          {steps.length ? <>
            <div className="rr-plot" role="group" aria-label="Score history from start to finish">
              <ScoreHistoryChart compact recap hideDetailBar snapshots={steps} teamIds={ids}
                teamNames={new Map(rows.map(t => [t.id, t.name]))}
                selectedTeamId={focus?.id ?? null} onSelectTeam={setChoice} />
            </div>
            <div className="rr-follow">
              <i style={{ background: focus ? getTeamColor(focus.id, ids) : 'currentColor' }} />
              <select aria-label="Highlight a team on the graph" value={focus?.id ?? ''}
                onChange={e => setChoice(e.target.value || null)}>
                <option value="">All teams</option>
                {rows.map(t => <option key={t.id} value={t.id}>{t.name}{t.id === mine?.id && ' (you)'}</option>)}
              </select>
              <b aria-live="polite">{focus ? focus.score.toLocaleString() : rows.length + ' teams'}</b>
            </div>
          </> : <div className="rr-empty">
            <p>Score history isn’t available for this game.</p>
            <button onClick={() => switchTo(true)}>View standings →</button>
          </div>}
        </div>
      </div>
      <section className="rr-actions" aria-label="Contact the host">
        <FeedbackForm roomId={roomId} teamId={team?.id} teamName={team?.name} />
        {VENMO_HANDLE && <a href={venmoUrl()} target="_blank" rel="noopener noreferrer"
          aria-label={'Tip @' + VENMO_HANDLE + ' on Venmo'}>
          Tip on Venmo <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 18 18 6M6 6h12v12"/></svg>
        </a>}
      </section>
      <div className="rr-more">
        <MailingListSignup roomId={roomId} teamName={team?.name} />
        <VenueFooter />
      </div>
    </div>
  </main>
}
