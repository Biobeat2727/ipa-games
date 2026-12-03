import { useEffect, useState } from 'react'
import { supabase } from '../../lib/supabase'
import ScoreHistoryChart, { getTeamColor, type ScoreSnapshot } from '../../components/ScoreHistoryChart'
import { TipJarProjector } from '../../components/TipJar'

// Rebuilds the end-of-game "Final Pour" score map from a finished room's saved
// rooms.score_snapshots, laid out like the projector's version, so the graph can
// be screenshotted after the lobby is closed. Usage: /preview/score-map?room=CODE
type TeamRow = { id: string; name: string; score: number }

export default function ScoreMapReplay() {
  const code = (new URLSearchParams(window.location.search).get('room') ?? '').trim().toUpperCase()
  const [snapshots, setSnapshots] = useState<ScoreSnapshot[] | null>(null)
  const [teams, setTeams] = useState<TeamRow[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!code) { setError('Add ?room=CODE to the URL'); return }
    ;(async () => {
      const { data: room, error: roomErr } = await supabase
        .from('rooms').select('id, score_snapshots').eq('code', code)
        .order('created_at', { ascending: false }).limit(1).maybeSingle()
      if (roomErr || !room) { setError(roomErr?.message ?? `No room ${code}`); return }
      const snaps = (room.score_snapshots ?? []) as ScoreSnapshot[]
      if (snaps.length === 0) { setError(`Room ${code} has no saved score history`); return }
      const { data: teamRows } = await supabase.from('teams').select('id, name, score').eq('room_id', room.id)
      const final = new Map(snaps[snaps.length - 1].scores.map(s => [s.team_id, s.score]))
      const known = new Map((teamRows ?? []).map(t => [t.id, t as TeamRow]))
      // Every team that appears in the history, even if it was later removed
      const ids = new Set<string>([...known.keys(), ...snaps.flatMap(s => s.scores.map(x => x.team_id))])
      setTeams([...ids].map(id => ({
        id,
        name: known.get(id)?.name ?? 'Removed team',
        score: final.get(id) ?? known.get(id)?.score ?? 0,
      })).sort((a, b) => b.score - a.score))
      setSnapshots(snaps)
    })()
  }, [code])

  if (error) return <div className="h-screen bar-bg text-white flex items-center justify-center text-2xl">{error}</div>
  if (!snapshots) return <div className="h-screen bar-bg text-gray-400 flex items-center justify-center text-2xl">Loading {code}…</div>

  const teamIds = teams.map(t => t.id)
  const teamNameMap = new Map(teams.map(t => [t.id, t.name]))
  const dense = teams.length > 8
  const rowFont = `clamp(0.75rem, min(1.7vw, calc(75vh / ${(Math.max(teams.length, 4) * 1.6).toFixed(1)})), 2.25rem)`
  return (
    <div className="h-screen bar-bg text-white flex flex-col px-8 py-5 gap-4 overflow-hidden">
      <div className="shrink-0 flex items-baseline justify-center gap-x-6 flex-wrap text-center">
        <p className="text-gray-500 uppercase tracking-[0.4em]" style={{ fontSize: 'clamp(0.9rem, 1.5vw, 1.25rem)' }}>
          The whole game, every swing
        </p>
        <p className="font-black text-yellow-400 leading-none" style={{ fontSize: 'clamp(2rem, 4.5vw, 4rem)' }}>
          🍻 The Final Pour
        </p>
        <p className="text-gray-400 font-semibold" style={{ fontSize: 'clamp(0.9rem, 1.5vw, 1.25rem)' }}>
          Cheers to every team 🍻
        </p>
      </div>
      <div className="flex-1 min-h-0 flex gap-6">
        <div className="flex-1 min-w-0 min-h-0">
          <ScoreHistoryChart snapshots={snapshots} teamNames={teamNameMap} teamIds={teamIds} hideDetailBar />
        </div>
        <div className="shrink-0 min-h-0 flex flex-col justify-center overflow-hidden" style={{ width: 'clamp(14rem, 22vw, 26rem)' }}>
          <div className={`flex flex-col ${dense ? 'gap-0.5' : 'gap-2'}`}>
            {teams.map((team, i) => (
              <div key={team.id} className="flex items-center gap-2 min-w-0" style={{ fontSize: rowFont }}>
                <span className="inline-block rounded-full shrink-0"
                  style={{ width: '0.75em', height: '0.75em', background: getTeamColor(team.id, teamIds) }} />
                <span className="shrink-0 text-gray-400 tabular-nums" style={{ minWidth: '1.6em' }}>
                  {i < 3 ? ['🥇', '🥈', '🥉'][i] : `#${i + 1}`}
                </span>
                <span className="flex-1 min-w-0 truncate font-semibold text-gray-200">{team.name}</span>
                <span className={`shrink-0 font-mono font-black tabular-nums ${team.score < 0 ? 'text-red-400' : 'text-yellow-400'}`}>
                  {team.score.toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <TipJarProjector style={{ fontSize: 'clamp(0.8rem, 1.3vw, 1.15rem)' }} />
    </div>
  )
}
