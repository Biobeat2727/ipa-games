import { placesByScore } from '../lib/standings'

interface TeamScore {
  id: string
  name: string
  score: number
}

interface Props {
  teams: TeamScore[]
  myTeamId?: string | null
  onClose: () => void
}

export default function ScoreOverlay({ teams, myTeamId, onClose }: Props) {
  const sorted = [...teams].sort((a, b) => b.score - a.score)

  const place = placesByScore(sorted.map(t => t.score))

  return (
    // overflow-y-auto + m-auto (not justify-center): a long list scrolls from the
    // top instead of clipping rank 1 off-screen, while short lists stay centered
    <div
      className="fixed inset-0 z-[100] ti-scores flex flex-col overflow-y-auto p-6"
      onClick={onClose}
    >
      <div className="m-auto w-full max-w-sm">
        <h2 className="ti-title mb-5 text-center">All scores</h2>
        <ol>
          {sorted.map(team => (
            <li key={team.id} aria-current={team.id === myTeamId || undefined}
              className="ti-row flex items-center gap-3 py-3 px-3">
              <span className="w-6 shrink-0 text-center text-gray-400">{place(team.score)}</span>
              <span className="flex-1 min-w-0 font-semibold break-words">{team.name}</span>
              <span className={team.score < 0 ? 'text-red-400' : 'text-yellow-400'}>{team.score.toLocaleString()}</span>
            </li>
          ))}
        </ol>
        <button className="btn-beer mt-6 rounded-xl py-3 w-full font-bold">Close scores</button>
      </div>
    </div>
  )
}
