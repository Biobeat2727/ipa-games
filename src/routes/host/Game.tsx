import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { ablyClient, serverNow } from '../../lib/ably'
import { clearHostSession } from '../../lib/session'
import type { Buzz, FinalPhase, Question, Room, ScoreSnapshot, Team, Wager } from '../../lib/types'
import { RulesGuide } from '../../components/RulesGuide'
import ScoreHistoryChart from '../../components/ScoreHistoryChart'
import { compareCategoryOrder } from '../../lib/categoryOrder'
import { useWakeLock } from '../../lib/useWakeLock'
import { useEmptyTeamSweep } from '../../lib/useEmptyTeamSweep'
import ConfirmAction from '../../components/ConfirmAction'
import TeamManagePanel from '../../components/TeamManagePanel'
import BlockedList from '../../components/BlockedList'
import MailingListExport from '../../components/MailingListExport'
import {
  FIRST_ROUND,
  FINAL_TAP_LABEL,
  REGULAR_ROUNDS,
  doubleTapMaxWager,
  clampDoubleTapWager,
  isLastRegularRound,
  isRegularRoundStatus,
  nextPhaseLabel,
  nextStatusAfter,
  roundLabel,
  statusToRound,
} from '../../lib/rounds'
import { findFinalTapCategory, regularCategories } from '../../lib/finalTap'
import { CHEERS_WINDOW_MS, cheersMembers, cheersJudgingUnlocked, type CheersPayload } from '../../lib/cheers'

const RESPONSE_SECONDS = 40

// Buzzer reveal is scheduled this many ms in the future so every device flips to
// the buzz screen at the same shared wall-clock instant, instead of "whenever the
// broadcast happens to arrive." Must comfortably exceed worst-case Ably delivery.
// It's taken before the activation write (so the database can hold the buzzer
// and the clue text until that instant), hence the extra 100ms for the write.
// Random light (docs/fairness-update-spec.md §1): each clue's delay is picked once,
// here on the host, uniformly between these two, so regulars can't tap on a learned
// rhythm. The minimum must stay >= 550 (broadcast delivery buffer).
const REVEAL_DELAY_MIN_MS = 550
const REVEAL_DELAY_MAX_MS = 1500
function pickRevealDelayMs(): number {
  return REVEAL_DELAY_MIN_MS + Math.floor(Math.random() * (REVEAL_DELAY_MAX_MS - REVEAL_DELAY_MIN_MS + 1))
}

/** Host answer timer for one buzz, from its server-owned response_deadline_at
 *  against serverNow() so it matches the phones (fairness spec §4). */
function BuzzTimer({ buzz, now, large = false }: { buzz: Buzz; now: number; large?: boolean }) {
  if (buzz.status !== 'pending') return null
  const size = large ? 'text-3xl' : 'text-sm'
  if (buzz.response) return <span className={`${size} font-black text-green-400 shrink-0`}>Answered ✓</span>
  const msLeft = new Date(buzz.response_deadline_at).getTime() - now
  if (msLeft <= 0) return <span className={`${size} font-black text-gray-500 shrink-0`}>Out of time</span>
  return (
    <span className={`font-mono ${large ? 'text-4xl' : 'text-lg'} font-black tabular-nums leading-none shrink-0 ${msLeft < 5000 ? 'text-red-400' : 'text-yellow-400'}`}>
      {Math.ceil(msLeft / 1000)}
    </span>
  )
}

/** Final Tap qualification: every team above 0 plays. If nobody is in the black
 *  (rough night), fall back to the top 3 so the game still gets its finale. */
function fjAdvancing<T extends { id: string }>(ranked: T[], scoreOf: (t: T) => number): T[] {
  const positive = ranked.filter(t => scoreOf(t) > 0)
  return positive.length > 0 ? positive : ranked.slice(0, 3)
}

type CategoryRow = {
  id: string
  name: string
  round: number
  description: string | null
  questions: Question[]
}

interface Props {
  roomId: string
  initialRoom: Room
  teams: Team[]
  onTeamRemoved: (teamId: string) => void
  onSignOut: () => Promise<void>
}

export default function Game({ roomId, initialRoom, teams: initialTeams, onTeamRemoved, onSignOut }: Props) {
  useWakeLock() // keep the host device awake for the whole game
  const [room, setRoom]             = useState<Room>(initialRoom)
  // Live roster. Seeded from the lobby's snapshot (which can still be filling in
  // on a host reload), then kept current from the database: late joiners appear
  // and kicked teams drop out without a refresh.
  const [teams, setTeams]           = useState<Team[]>(initialTeams)
  useEffect(() => { setTeams(initialTeams) }, [initialTeams])
  const teamsRef          = useRef<Team[]>(initialTeams)
  teamsRef.current        = teams
  const rosterRefreshRef  = useRef<(() => void) | null>(null)
  const unknownTriedRef   = useRef<Set<string>>(new Set())
  // Host moderation (supabase/phase_b_moderation.sql): which team's panel is open,
  // and a bump that tells the Blocked list to reload after a block
  const [manageTeamId, setManageTeamId] = useState<string | null>(null)
  const [blocksVersion, setBlocksVersion] = useState(0)
  const [kickConfirmTeamId, setKickConfirmTeamId] = useState<string | null>(null)
  const [kickingTeamId, setKickingTeamId]         = useState<string | null>(null)
  const [categories, setCategories] = useState<CategoryRow[]>([])
  const [catIds, setCatIds]         = useState<string[]>([])
  const [buzzes, setBuzzes]         = useState<Buzz[]>([])
  const [scores, setScores]         = useState<Map<string, number>>(
    new Map(teams.map(t => [t.id, t.score]))
  )
  const [judgingBuzzId, setJudgingBuzzId]     = useState<string | null>(null)
  const [judgmentSaving, setJudgmentSaving]   = useState(false)
  const [judgmentError, setJudgmentError]     = useState('')
  // Writes that used to fail silently: local state and the broadcast would still
  // say "done", leaving phones/projector disagreeing with the database mid-game.
  const [actionError, setActionError]         = useState('')
  const [judgmentRetry, setJudgmentRetry]     = useState<'correct' | 'wrong' | null>(null)
  // Server-clock "now" for the per-buzz answer timers; ticks only while a clue is live
  const [nowMs, setNowMs]                     = useState(() => serverNow())
  // Cheers! on/off (app_settings.cheers_enabled). null = not loaded yet.
  const [cheersEnabled, setCheersEnabled]     = useState<boolean | null>(null)
  const [cheersSaving, setCheersSaving]       = useState(false)
  const [currentTurnTeamId, setCurrentTurnTeamId] = useState<string | null>(initialRoom.current_turn_team_id ?? null)
  // Read inside async judgment handlers, where the render closure can be stale
  const currentTurnTeamIdRef = useRef<string | null>(initialRoom.current_turn_team_id ?? null)
  const [previewInfo, setPreviewInfo] = useState<{
    questionId: string; categoryName: string; pointValue: number | null; startTs: number; doubleTapWager?: number
  } | null>(null)
  const [doubleTapWager, setDoubleTapWager] = useState<number | null>(null)
  const [dtPendingTeamId, setDtPendingTeamId] = useState<string | null>(null)
  // Host-picked Double Tap: team-assignment screen + host wager override input
  const [hostDtPickQ, setHostDtPickQ] = useState<Question | null>(null)
  const [hostWagerInput, setHostWagerInput] = useState('')
  const [pendingDeactivation, setPendingDeactivation] = useState(false)
  const [newGameConfirm, setNewGameConfirm] = useState(false)
  // Round → next round transition. The in-flight ref + status precondition in
  // beginNextRound stop a double-tapped "Begin Round N" from skipping a round.
  const [roundTransitionSaving, setRoundTransitionSaving] = useState(false)
  const [roundTransitionError, setRoundTransitionError]   = useState('')
  const roundTransitionInFlightRef = useRef(false)
  // Host chose to end the current round with clues still on the board — opens
  // the same "Round N complete" panel the natural finish would.
  const [manualRoundEnd, setManualRoundEnd] = useState(false)
  const [buzzOpenedAt, setBuzzOpenedAt]     = useState<number | null>(null)
  const [buzzWindowRemaining, setBuzzWindowRemaining] = useState<number | null>(null)

  // Beta-test tool (DEV-only, gated by the 🔬 Timing button below): toggle broadcasts
  // `debugTiming` inline on question_activated so every connected player self-reports
  // its reveal numbers back via `buzz_debug_report` — no per-device manual reading needed.
  // Round-start category reveal (Jeopardy-style). Only activates when the
  // round's categories carry descriptions; null = inactive.
  const [catRevealRound, setCatRevealRound] = useState<number | null>(null)
  const [guideStep, setGuideStep] = useState(-1)
  const [catRevealCount, setCatRevealCount] = useState(0)

  const [debugTimingMode, setDebugTimingMode] = useState(false)
  const [debugReports, setDebugReports] = useState<Array<{
    team: string; device: string; clkOffset: number; recvDelay: number | null; revealT: number; path: string
  }>>([])

  const broadcastRef        = useRef<ReturnType<typeof ablyClient.channels.get> | null>(null)
  const activationStartTsRef = useRef<number | null>(null)
  const judgmentInFlightRef = useRef(false)

  // ── Final Jeopardy state ──────────────────────────────────
  const [fjPhase, setFjPhase]               = useState<FinalPhase | null>(null)
  const [fjCategoryName, setFjCategoryName] = useState('')
  const [fjQuestion, setFjQuestion]         = useState<Question | null>(null)
  const [fjActiveTeamIds, setFjActiveTeamIds] = useState<Set<string>>(new Set())
  const [fjWagerStatus, setFjWagerStatus]   = useState<Map<string, boolean>>(new Map())
  const [fjWagers, setFjWagers]             = useState<Wager[]>([])
  const [fjRevealOrder, setFjRevealOrder]   = useState<string[]>([])
  const [fjReviewIdx, setFjReviewIdx]       = useState(0)
  const [fjJudgmentSaving, setFjJudgmentSaving] = useState(false)
  const [fjJudgmentError, setFjJudgmentError] = useState('')
  const [fjJudgmentRetry, setFjJudgmentRetry] = useState<'correct' | 'wrong' | null>(null)
  const [gameFinishSaving, setGameFinishSaving] = useState(false)
  const [gameFinishError, setGameFinishError] = useState('')
  const [fjResponseDeadline, setFjResponseDeadline] = useState<number | null>(null)
  const [fjTimerSeconds, setFjTimerSeconds] = useState(90)
  const [fjTimerExpired, setFjTimerExpired] = useState(false)
  const [fjTransitionSaving, setFjTransitionSaving] = useState(false)
  const [fjTransitionError, setFjTransitionError] = useState('')
  const fjActiveTeamIdsRef   = useRef<Set<string>>(new Set())
  const fjExpiryInProgress   = useRef(false)
  const fjJudgmentInFlightRef = useRef(false)
  const gameFinishInFlightRef = useRef(false)

  // Score adjustment
  const [editingScoreTeamId, setEditingScoreTeamId] = useState<string | null>(null)
  const [editingScoreValue, setEditingScoreValue]   = useState('')

  // Round intermission (score history graph between rounds)
  const [intermissionSnapshots, setIntermissionSnapshots] = useState<ScoreSnapshot[] | null>(null)

  // Per-judgment score history — the data behind the intermission bump chart.
  // Every score-changing judgment appends one snapshot; persisted to
  // rooms.score_snapshots so a host page refresh doesn't lose the round's story.
  const scoreHistoryRef = useRef<ScoreSnapshot[]>(initialRoom.score_snapshots ?? [])

  function recordScoreSnapshot(updatedScores: Map<string, number>, label?: string) {
    const snap: ScoreSnapshot = {
      label: label ?? `#${scoreHistoryRef.current.length + 1}`,
      scores: teams.map(t => ({ team_id: t.id, score: updatedScores.get(t.id) ?? t.score })),
    }
    scoreHistoryRef.current = [...scoreHistoryRef.current, snap]
    supabase.from('rooms').update({ score_snapshots: scoreHistoryRef.current }).eq('id', roomId).then(() => {})
  }

  // ── Setup ────────────────────────────────────────────────

  useEffect(() => {
    async function load() {
      // select('*') + client-side sort — naming description/position here (or
      // ordering by them) would error the whole query and blank the board on a
      // database missing either migration; with * the columns are simply absent
      // and the features degrade instead of breaking.
      const { data: catRows } = await supabase
        .from('categories').select('*')
        .eq('room_id', roomId)
      if (!catRows) return
      const cats = [...catRows].sort((a, b) => a.round - b.round || compareCategoryOrder(a, b))

      const ids = cats.map(c => c.id)
      const { data: questions } = await supabase
        .from('questions').select().in('category_id', ids)

      setCategories(cats.map(cat => ({
        ...cat,
        questions: (questions ?? [])
          .filter(q => q.category_id === cat.id)
          .sort((a, b) => (a.point_value ?? 0) - (b.point_value ?? 0)),
      })))
      setCatIds(ids)
    }
    load()
  }, [roomId])

  // Broadcast channel
  useEffect(() => {
    let autoAssigned = false
    const ch = ablyClient.channels.get(`room:${initialRoom.id}`)
    ch.subscribe('question_preview', async ({ data }) => {
      const p = data as { questionId: string; categoryName: string; pointValue: number | null; startTs: number; doubleTapWager?: number; doubleTapPending?: boolean; selectorTeamId?: string }
      // Only display a preview that won the atomic database claim. This also
      // rejects a stale Double Tap wager sent after the host undid the pick.
      const { data: selectionRoom } = await supabase
        .from('rooms')
        .select('pending_question_id, pending_selection_team_id, pending_selection_wager')
        .eq('id', roomId)
        .single()
      if (
        selectionRoom?.pending_question_id !== p.questionId
        || (p.selectorTeamId && selectionRoom.pending_selection_team_id !== p.selectorTeamId)
        || (p.doubleTapWager !== undefined && selectionRoom.pending_selection_wager !== p.doubleTapWager)
      ) return
      if (p.doubleTapPending) {
        if (p.selectorTeamId) setDtPendingTeamId(p.selectorTeamId)
        return // wait for real preview after wager
      }
      setDtPendingTeamId(null)
      setPreviewInfo(p)
      if (p.doubleTapWager !== undefined) setDoubleTapWager(p.doubleTapWager)
      else setDoubleTapWager(null)
    })
    ch.subscribe('question_activated', ({ data }) => {
      const { question_id } = data as { question_id: string }
      setPreviewInfo(null)
      setRoom(prev => ({ ...prev, current_question_id: question_id }))
    })
    ch.subscribe('fj_wager_locked', ({ data }) => {
      const { team_id } = data as { team_id: string }
      setFjWagerStatus(prev => new Map([...prev, [team_id, true]]))
    })
    ch.subscribe('buzz_debug_report', ({ data }) => {
      setDebugReports(prev => [...prev, data as typeof prev[number]])
    })
    // Auto-assign first turn. The lobby already uses this same channel, so it
    // may be attached before Game mounts and never emit another attached event.
    const ensureInitialTurn = () => {
      // Only a regular round has a "pick". A host reload during Final Tap used to
      // hand the first team a phantom turn and light up "picking" on the scoreboard.
      if (!autoAssigned && teams.length > 0 && isRegularRoundStatus(initialRoom.status)) {
        autoAssigned = true
        const persistedTeamId = initialRoom.current_turn_team_id
        const firstTeamId = persistedTeamId && teams.some(t => t.id === persistedTeamId)
          ? persistedTeamId
          : teams[0].id
        setCurrentTurnTeamId(firstTeamId)
        ch.publish('turn_change', { team_id: firstTeamId })
        if (!persistedTeamId) {
          supabase.from('rooms').update({
            current_turn_team_id: firstTeamId,
            pending_question_id: null,
            pending_selection_team_id: null,
            pending_selection_session_id: null,
            pending_selection_claimed_at: null,
            pending_selection_wager: null,
          }).eq('id', roomId).then(() => {})
        }
      }
    }
    // A phone/projector that just started a round (or loaded mid-round) holds its
    // headers hidden and asks where the intro stands — answer from live state.
    ch.subscribe('category_reveal_sync', () => replyRevealSyncRef.current())
    ch.on('attached', ensureInitialTurn)
    broadcastRef.current = ch
    if (ch.state === 'attached') ensureInitialTurn()
    return () => {
      ch.off('attached', ensureInitialTurn)
      ch.unsubscribe()
      broadcastRef.current = null
    }
  }, [initialRoom.code]) // eslint-disable-line react-hooks/exhaustive-deps

  // Subscribe to room + team score changes
  useEffect(() => {
    // Full roster + scores from the database. Runs on subscribe and whenever a
    // team is added (late join); kicks update local state directly.
    const refreshRoster = async () => {
      const { data } = await supabase
        .from('teams').select().eq('room_id', roomId).order('created_at', { ascending: true })
      if (!data) return
      setTeams(data)
      setScores(new Map(data.map(t => [t.id, t.score])))
    }
    rosterRefreshRef.current = () => { void refreshRoster() }
    // Backups for a late join. The database INSERT event alone is not enough: a
    // dropped or expired Supabase realtime channel silently stops delivering it,
    // which left late teams off the host list (their buzzes read "Unknown").
    // 1. phones broadcast team_joined over Ably after creating/joining a team;
    const onTeamJoined = () => { void refreshRoster() }
    const ablyCh = ablyClient.channels.get(`room:${roomId}`)
    ablyCh.subscribe('team_joined', onTeamJoined)
    // 2. a light poll that only touches state when the roster itself changed
    //    (scores stay owned by judge results + UPDATE events, so no flicker).
    const pollRoster = async () => {
      const { data } = await supabase
        .from('teams').select('id, name').eq('room_id', roomId)
      if (!data) return
      const known = teamsRef.current
      const changed = data.length !== known.length ||
        data.some(t => known.find(k => k.id === t.id)?.name !== t.name)
      if (changed) void refreshRoster()
    }
    const rosterPoll = setInterval(() => { void pollRoster() }, 5000)
    const ch = supabase.channel(`host-game-${roomId}`)
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `id=eq.${roomId}` },
        payload => {
          const nextRoom = payload.new as Room
          setRoom(nextRoom)
          if (nextRoom.current_turn_team_id !== undefined) {
            setCurrentTurnTeamId(nextRoom.current_turn_team_id ?? null)
          }
        })
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'teams', filter: `room_id=eq.${roomId}` },
        payload => {
          const t = payload.new as Team
          setScores(prev => new Map([...prev, [t.id, t.score]]))
        })
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'teams', filter: `room_id=eq.${roomId}` },
        () => { void refreshRoster() })
      .subscribe(status => {
        if (status === 'SUBSCRIBED') void refreshRoster()
      })
    return () => {
      supabase.removeChannel(ch)
      ablyCh.unsubscribe('team_joined', onTeamJoined)
      clearInterval(rosterPoll)
      rosterRefreshRef.current = null
    }
  }, [roomId])

  // 3. a buzz (or turn) from a team we have never heard of means the roster is
  //    stale — fetch it right away instead of waiting for the poll.
  useEffect(() => {
    // Once per unknown id: a kicked team's leftover buzz must not loop fetches.
    const unknown = [...buzzes.map(b => b.team_id), currentTurnTeamId]
      .filter((id): id is string => !!id && !teams.some(t => t.id === id) && !unknownTriedRef.current.has(id))
    if (unknown.length === 0) return
    unknown.forEach(id => unknownTriedRef.current.add(id))
    rosterRefreshRef.current?.()
  }, [buzzes, currentTurnTeamId, teams])

  // Restore an accepted preview from the database after a host refresh or a
  // missed broadcast. Double Tap waits here until its winning device saves a wager.
  useEffect(() => {
    const questionId = room.pending_question_id
    if (!questionId || room.current_question_id || previewInfo) return
    const category = categories.find(c => c.questions.some(q => q.id === questionId))
    const question = category?.questions.find(q => q.id === questionId)
    if (!category || !question) return

    if (question.is_double_tap && room.pending_selection_wager == null) {
      setDtPendingTeamId(room.pending_selection_team_id ?? null)
      return
    }

    setDtPendingTeamId(null)
    setPreviewInfo({
      questionId,
      categoryName: category.name,
      pointValue: question.point_value,
      startTs: room.pending_selection_claimed_at
        ? new Date(room.pending_selection_claimed_at).getTime()
        : Date.now(),
      ...(room.pending_selection_wager != null
        ? { doubleTapWager: room.pending_selection_wager }
        : {}),
    })
    setDoubleTapWager(room.pending_selection_wager ?? null)
  }, [
    room.pending_question_id,
    room.pending_selection_team_id,
    room.pending_selection_claimed_at,
    room.pending_selection_wager,
    room.current_question_id,
    categories,
    previewInfo,
  ])

  // Subscribe to question updates filtered to this room's categories only
  useEffect(() => {
    if (catIds.length === 0) return
    const ch = supabase.channel(`host-questions-${roomId}`)
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'questions',
          filter: `category_id=in.(${catIds.join(',')})` },
        payload => {
          const q = payload.new as Question
          setCategories(prev => prev.map(cat => ({
            ...cat,
            questions: cat.questions.map(old => old.id === q.id ? q : old),
          })))
        })
      .subscribe()
    return () => { supabase.removeChannel(ch) }
  }, [roomId, catIds])

  // Subscribe to buzzes for the active question
  const fetchBuzzes = useCallback(async (questionId: string) => {
    const { data } = await supabase
      .from('buzzes').select().eq('question_id', questionId).order('buzzed_at', { ascending: true })
    setBuzzes(data ?? [])
  }, [])

  useEffect(() => {
    const qId = room.current_question_id
    if (!qId) {
      setBuzzes([])
      setJudgingBuzzId(null)
      return
    }
    fetchBuzzes(qId)
    const ch = supabase.channel(`host-buzzes-${qId}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'buzzes', filter: `question_id=eq.${qId}` },
        () => fetchBuzzes(qId))
      .subscribe()
    const poll = setInterval(() => fetchBuzzes(qId), 2000)
    return () => { supabase.removeChannel(ch); clearInterval(poll) }
  }, [room.current_question_id, fetchBuzzes])

  // FJ wager subscription — keep fjWagers in sync through review so late auto-submits arrive
  useEffect(() => {
    if (!fjPhase || fjPhase === 'done') return
    const fetchWagers = async () => {
      const { data } = await supabase.from('wagers').select().eq('room_id', roomId)
      setFjWagers(data ?? [])
    }
    const ch = supabase.channel(`host-fj-wagers-${roomId}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'wagers', filter: `room_id=eq.${roomId}` },
        fetchWagers)
      .subscribe(async () => { await fetchWagers() })
    return () => { supabase.removeChannel(ch) }
  }, [fjPhase, roomId])

  // Keep fjActiveTeamIdsRef in sync so the timer expiry effect always has fresh values
  useEffect(() => { fjActiveTeamIdsRef.current = fjActiveTeamIds }, [fjActiveTeamIds])
  useEffect(() => { currentTurnTeamIdRef.current = currentTurnTeamId }, [currentTurnTeamId])

  // FJ 90-second answer timer
  useEffect(() => {
    if (fjPhase !== 'question' || fjResponseDeadline === null) return
    const tick = () => {
      const millisecondsRemaining = fjResponseDeadline - serverNow()
      const remaining = Math.max(0, Math.ceil(millisecondsRemaining / 1000))
      setFjTimerSeconds(remaining)
      if (millisecondsRemaining <= 0) setFjTimerExpired(true)
    }
    tick()
    const id = setInterval(tick, 500)
    return () => clearInterval(id)
  }, [fjPhase, fjResponseDeadline])

  // FJ timer expiry → broadcast, wait for player auto-submits, fresh fetch, build reveal order
  useEffect(() => {
    if (!fjTimerExpired || fjPhase !== 'question' || fjExpiryInProgress.current) return
    fjExpiryInProgress.current = true
    setFjTimerExpired(false)
    broadcastRef.current?.publish('fj_timer_expired', {})

    // Capture synchronously before any awaits
    const activeIds    = fjActiveTeamIdsRef.current
    const currentTeams = teams
    const currentScores = scores

    ;(async () => {
      // Check if all responses are already in — if so, skip the wait
      const { data: earlyData } = await supabase.from('wagers').select().eq('room_id', roomId)
      const earlyWagers = earlyData ?? []
      const allAlreadyIn = [...activeIds].every(id =>
        earlyWagers.some(w => w.team_id === id && w.response !== null)
      )

      // Only wait when players still need time to receive the broadcast and auto-submit
      if (!allAlreadyIn) await new Promise(resolve => setTimeout(resolve, 1500))

      const { data } = await supabase.from('wagers').select().eq('room_id', roomId)
      const latestWagers = data ?? []
      setFjWagers(latestWagers)

      const order = currentTeams
        .filter(t => activeIds.has(t.id))
        .sort((a, b) => (currentScores.get(a.id) ?? 0) - (currentScores.get(b.id) ?? 0))
        .map(t => t.id)
      const firstReviewTeamId = order[0] ?? null
      const { error: phaseError } = await supabase
        .from('rooms')
        .update({ final_phase: 'review', final_review_team_id: firstReviewTeamId })
        .eq('id', roomId)
      if (phaseError) {
        fjExpiryInProgress.current = false
        setFjTransitionError("Couldn't save the review phase. Retrying is safe.")
        return
      }

      setRoom(prev => ({
        ...prev,
        final_phase: 'review',
        final_review_team_id: firstReviewTeamId,
      }))
      setFjRevealOrder(order)
      setFjReviewIdx(0)
      setFjPhase('review')

      if (order.length > 0) {
        const wager = latestWagers.find(w => w.team_id === order[0])
        broadcastRef.current?.publish('fj_answer_reveal', { team_id: order[0], team_name: teamName(order[0]), response: wager?.response ?? null })
      }
    })()
  }, [fjTimerExpired]) // eslint-disable-line react-hooks/exhaustive-deps

  // Rehydrate FJ state on host page refresh
  useEffect(() => {
    if (room.status !== 'final_jeopardy' || fjPhase !== null) return
    ;(async () => {
      const fjCat = await findFinalTapCategory(roomId, 'host')
      setFjCategoryName(fjCat?.name ?? FINAL_TAP_LABEL)
      if (fjCat) {
        const { data: q } = await supabase.from('questions').select().eq('id', fjCat.questionId).single()
        setFjQuestion(q ?? null)
      }

      // Roster straight from the database. The `teams` prop is a snapshot from
      // the moment Game mounted, and on a host reload it can still be EMPTY at
      // that instant (the lobby's two boot fetches race and the first result is
      // discarded) — building the review order from it left the panel on
      // "Loading review…" and even tried to finish the game.
      const { data: teamRows } = await supabase.from('teams').select().eq('room_id', roomId)
      const roster: Team[] = teamRows && teamRows.length > 0 ? teamRows : teams
      const scoreOf = (t: Team) => scores.get(t.id) ?? t.score
      let activeIds = new Set(roster.filter(t => t.is_active).map(t => t.id))
      if (activeIds.size === 0 && roster.length > 0) {
        // Impossible in a real Final (at least the top 3 advance) — rebuild with
        // the same rule startFinalJeopardy applied rather than strand the host.
        const ranked = [...roster].sort((a, b) => scoreOf(b) - scoreOf(a))
        activeIds = new Set(fjAdvancing(ranked, scoreOf).map(t => t.id))
      }
      setFjActiveTeamIds(activeIds)

      const { data: wagerData } = await supabase.from('wagers').select().eq('room_id', roomId)
      const wagers = wagerData ?? []
      setFjWagers(wagers)
      setFjWagerStatus(new Map(wagers.map(w => [w.team_id, true])))

      const persistedPhase = room.final_phase
      if (persistedPhase === 'starting') {
        setFjPhase('starting')
        return
      }
      if (persistedPhase === 'wager') {
        setFjPhase('wager')
        return
      }
      if (persistedPhase === 'question' && room.final_question_id && room.final_response_deadline_at) {
        const deadline = new Date(room.final_response_deadline_at).getTime()
        setFjResponseDeadline(deadline)
        setFjPhase('question')
        if (deadline <= serverNow()) setFjTimerExpired(true)
        return
      }
      if (!persistedPhase && wagers.length === 0) {
        setFjPhase('starting')
        return
      }
      if (!persistedPhase && !wagers.some(w => w.response !== null)) {
        setFjPhase('wager')
        return
      }
      // Review phase — reconstruct reveal order (lowest score first, same as timer expiry)
      const order = roster
        .filter(t => activeIds.has(t.id))
        .sort((a, b) => scoreOf(a) - scoreOf(b))
        .map(t => t.id)
      setFjRevealOrder(order)
      if (order.length === 0) {
        // No roster at all (database unreachable): show the panel with Retry
        // instead of guessing — and never call finish_game on an empty order.
        setFjReviewIdx(0)
        setFjPhase('review')
        setFjTransitionError("Couldn't load the teams for review. Check the connection and tap Retry.")
        return
      }
      const firstPending = order.findIndex(tid => {
        const w = wagers.find(w => w.team_id === tid)
        return !w || w.status === 'pending'
      })
      const persistedReviewIdx = room.final_review_team_id
        ? order.indexOf(room.final_review_team_id)
        : -1
      const persistedReviewWager = room.final_review_team_id
        ? wagers.find(w => w.team_id === room.final_review_team_id)
        : null
      const reviewIdx = persistedReviewIdx >= 0
        && (!persistedReviewWager || persistedReviewWager.status === 'pending')
        ? persistedReviewIdx
        : firstPending
      const recoveredReviewIdx = reviewIdx >= 0 ? reviewIdx : Math.max(order.length - 1, 0)
      setFjReviewIdx(recoveredReviewIdx)
      setFjPhase('review')
      const recoveredReviewTeamId = order[recoveredReviewIdx] ?? null
      if (firstPending >= 0 && recoveredReviewTeamId !== room.final_review_team_id) {
        await persistFinalReviewTeam(recoveredReviewTeamId)
      }
      if (firstPending < 0) await finishGame()
    })()
    // fjPhase is a dependency so the review panel's Retry (setFjPhase(null)) can
    // re-run this recovery; every non-null phase returns at the guard above.
  }, [room.status, fjPhase]) // eslint-disable-line react-hooks/exhaustive-deps

  // Double Tap only: auto-start judging when the selecting team's buzz arrives.
  // Regular questions use the manual Judge button so the host can read all responses first.
  useEffect(() => {
    if (doubleTapWager === null || judgingBuzzId !== null) return
    const pending = buzzes.filter(b => b.status === 'pending')
    if (pending.length === 0) return
    const buzz    = pending[0]
    const startTs = Date.now()
    setJudgingBuzzId(buzz.id)
    broadcastRef.current?.publish('timer_start', {
      start_timestamp: startTs,
      duration_seconds: RESPONSE_SECONDS,
      team_id: buzz.team_id,
      buzz_id: buzz.id,
      team_name: teams.find(t => t.id === buzz.team_id)?.name ?? 'Unknown',
    })
  }, [buzzes, doubleTapWager, judgingBuzzId, teams]) // eslint-disable-line react-hooks/exhaustive-deps

  // Answer timers: one server-clock tick drives every buzz's countdown
  useEffect(() => {
    if (!room.current_question_id) return
    setNowMs(serverNow())
    const id = setInterval(() => setNowMs(serverNow()), 250)
    return () => clearInterval(id)
  }, [room.current_question_id])

  // Cheers! switch. Re-read periodically so a flip made directly in Supabase shows here.
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      const { data } = await supabase.from('app_settings').select('cheers_enabled').eq('id', 1).maybeSingle()
      if (!cancelled && data) setCheersEnabled(data.cheers_enabled)
    }
    void load()
    const id = setInterval(load, 15_000)
    return () => { cancelled = true; clearInterval(id) }
  }, [])

  async function toggleCheers() {
    if (cheersEnabled === null || cheersSaving) return
    setCheersSaving(true)
    const { data, error } = await supabase.rpc('set_cheers_enabled', { p_room_id: roomId, p_enabled: !cheersEnabled })
    setCheersSaving(false)
    if (error) { setActionError(`Couldn't change Cheers!: ${error.message}`); return }
    setCheersEnabled(data ?? false)
  }

  // Cheers!: tell phones who is tied (the database decided; buzzes.cheers).
  // Sent again whenever the group or its shared deadline changes.
  const cheersSigRef = useRef('')
  useEffect(() => {
    const qId = room.current_question_id
    const members = cheersMembers(buzzes, qId)
    if (!qId || members.length === 0) return
    const payload: CheersPayload = {
      question_id: qId,
      teams: members.map(b => ({ id: b.team_id, name: teamName(b.team_id) })),
      deadline: new Date(members[0].response_deadline_at).getTime(),
    }
    const sig = `${qId}|${payload.teams.map(t => `${t.id}:${t.name}`).join(',')}|${payload.deadline}`
    if (sig === cheersSigRef.current) return
    cheersSigRef.current = sig
    broadcastRef.current?.publish('cheers', payload)
  }, [buzzes, room.current_question_id, teams]) // eslint-disable-line react-hooks/exhaustive-deps

  // Buzz window countdown (25s from when host opened buzzer)
  useEffect(() => {
    if (!buzzOpenedAt) { setBuzzWindowRemaining(null); return }
    const BUZZ_WINDOW = 25
    const tick = () => {
      // buzzOpenedAt is server-clock time — compare against serverNow(), not Date.now()
      const remaining = Math.max(0, Math.floor(
        (buzzOpenedAt + BUZZ_WINDOW * 1000 - serverNow()) / 1000
      ))
      setBuzzWindowRemaining(remaining)
    }
    tick()
    const id = setInterval(tick, 500)
    return () => clearInterval(id)
  }, [buzzOpenedAt])

  // Reset expiry guard when a new question phase begins
  useEffect(() => {
    if (fjPhase === 'question') fjExpiryInProgress.current = false
  }, [fjPhase])

  // An early-end decision belongs to one round only
  useEffect(() => {
    setManualRoundEnd(false)
    setRoundTransitionError('')
  }, [room.status])

  // Auto-end FJ timer once every active team has submitted a response
  useEffect(() => {
    if (fjPhase !== 'question' || fjActiveTeamIds.size === 0 || fjExpiryInProgress.current) return
    const allIn = [...fjActiveTeamIds].every(id =>
      fjWagers.some(w => w.team_id === id && w.response !== null)
    )
    if (allIn) setFjTimerExpired(true)
  }, [fjWagers]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Actions ───────────────────────────────────────────────

  // Host pick from the question list. Runs the same preview flow as a player pick —
  // pending claim in the DB, then a question_preview broadcast so every screen gets
  // the category splash — instead of jumping straight to the buzzer. Double Taps
  // first ask the host which team is taking it.
  async function hostPreviewQuestion(q: Question) {
    if (q.is_double_tap) {
      setHostDtPickQ(q)
      return
    }
    const category = categories.find(c => c.id === q.category_id)
    const claimedAt = new Date().toISOString()
    const { error } = await supabase.from('rooms').update({
      pending_question_id: q.id,
      pending_selection_team_id: null,
      pending_selection_session_id: null,
      pending_selection_claimed_at: claimedAt,
      pending_selection_wager: null,
    }).eq('id', roomId)
    if (error) {
      console.error('hostPreviewQuestion failed:', error)
      return
    }
    setRoom(prev => ({
      ...prev,
      pending_question_id: q.id,
      pending_selection_team_id: null,
      pending_selection_session_id: null,
      pending_selection_claimed_at: claimedAt,
      pending_selection_wager: null,
    }))
    const preview = {
      questionId: q.id,
      categoryName: category?.name ?? '',
      pointValue: q.point_value,
      startTs: Date.now(),
    }
    // No selectorTeamId — receivers treat a selector-less preview as a plain reveal.
    broadcastRef.current?.publish('question_preview', preview)
    setDtPendingTeamId(null)
    setDoubleTapWager(null)
    setPreviewInfo(preview)
  }

  // Host-assigned Double Tap: claim the pick for a team with NO selecting session —
  // that signals every phone on the team to show the wager screen (first submit wins,
  // enforced by confirm_question_selection). Falls into the normal waiting-for-wager
  // flow, where the host can also set the wager directly.
  async function hostAssignDoubleTap(q: Question, teamId: string) {
    const category = categories.find(c => c.id === q.category_id)
    const claimedAt = new Date().toISOString()
    const { error } = await supabase.from('rooms').update({
      pending_question_id: q.id,
      pending_selection_team_id: teamId,
      pending_selection_session_id: null,
      pending_selection_claimed_at: claimedAt,
      pending_selection_wager: null,
    }).eq('id', roomId)
    if (error) {
      console.error('hostAssignDoubleTap failed:', error)
      return
    }
    setRoom(prev => ({
      ...prev,
      pending_question_id: q.id,
      pending_selection_team_id: teamId,
      pending_selection_session_id: null,
      pending_selection_claimed_at: claimedAt,
      pending_selection_wager: null,
    }))
    broadcastRef.current?.publish('question_preview', {
      questionId: q.id,
      categoryName: category?.name ?? '',
      pointValue: q.point_value ?? null,
      startTs: Date.now(),
      selectorTeamId: teamId,
      doubleTapPending: true,
      hostAssigned: true,
    })
    setHostDtPickQ(null)
    setHostWagerInput('')
    setDoubleTapWager(null)
    setDtPendingTeamId(teamId)
  }

  // Host wager override — set or change the pending Double Tap wager at any point
  // before the reveal, whether the pick came from a player or the host. Broadcasts
  // the standard post-wager preview, which also closes any open wager screens on
  // the team's phones.
  async function hostSetDtWager() {
    const teamId = room.pending_selection_team_id ?? dtPendingTeamId
    const questionId = room.pending_question_id ?? previewInfo?.questionId
    if (!teamId || !questionId) return
    const q = categories.flatMap(c => c.questions).find(x => x.id === questionId)
    const category = categories.find(c => c.id === q?.category_id)
    const parsed = parseInt(hostWagerInput)
    if (isNaN(parsed)) return
    // Same floor table as the phones and confirm_question_selection in the DB
    const wager = clampDoubleTapWager(parsed, scores.get(teamId) ?? 0, room.status)
    const { error } = await supabase.from('rooms')
      .update({ pending_selection_wager: wager })
      .eq('id', roomId)
      .eq('pending_question_id', questionId)
    if (error) {
      console.error('hostSetDtWager failed:', error)
      return
    }
    setRoom(prev => ({ ...prev, pending_selection_wager: wager }))
    const preview = {
      questionId,
      categoryName: category?.name ?? previewInfo?.categoryName ?? '',
      pointValue: q?.point_value ?? null,
      startTs: Date.now(),
      doubleTapWager: wager,
    }
    broadcastRef.current?.publish('question_preview', { ...preview, selectorTeamId: teamId })
    setDoubleTapWager(wager)
    setPreviewInfo(preview)
    setDtPendingTeamId(null)
    setHostWagerInput('')
  }

  // Open Buzzer from the keyboard or a presentation clicker, so the host can open
  // on the last word of the read. Acts only while the Open Buzzer button is on
  // screen (the ref is set only then) and never while typing in a field.
  const openBuzzerBtnRef = useRef<HTMLButtonElement | null>(null)
  // A second press before the first update lands would rewrite buzz_opened_at
  // with a later instant and move the reveal under everyone's thumbs.
  const openingBuzzerRef = useRef(false)
  async function openBuzzer(questionId: string) {
    if (openingBuzzerRef.current) return
    openingBuzzerRef.current = true
    try { await activateQuestion(questionId) } finally { openingBuzzerRef.current = false }
  }
  useEffect(() => {
    const OPEN_KEYS = new Set([' ', 'Enter', 'PageDown', 'ArrowRight'])
    function onKey(e: KeyboardEvent) {
      if (!OPEN_KEYS.has(e.key) || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return
      const btn = openBuzzerBtnRef.current
      if (!btn) return
      e.preventDefault() // don't also activate whatever button has focus
      btn.click()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  async function activateQuestion(questionId: string) {
    // Regular clue: the shared reveal instant, written in the same update that makes
    // the clue live. claim_buzz and questions_public hold the buzzer and the clue
    // text until this instant (supabase/phase_a_1_functions.sql). Double Tap has no
    // buzz window and reveals immediately (null).
    // serverNow() (Ably server clock) — NOT Date.now() — so devices with skewed OS
    // clocks still reveal together; each player also computes its delay via serverNow().
    const revealAt = doubleTapWager === null ? serverNow() + pickRevealDelayMs() : null
    const revealAtIso = revealAt === null ? null : new Date(revealAt).toISOString()
    const { error } = await supabase
      .from('rooms').update({
        current_question_id: questionId,
        buzz_opened_at: revealAtIso,
        pending_question_id: null,
        pending_selection_team_id: null,
        pending_selection_session_id: null,
        pending_selection_claimed_at: null,
        pending_selection_wager: null,
      }).eq('id', roomId)
    if (!error) {
      setRoom(prev => ({
        ...prev,
        current_question_id: questionId,
        buzz_opened_at: revealAtIso,
        pending_question_id: null,
        pending_selection_team_id: null,
        pending_selection_session_id: null,
        pending_selection_claimed_at: null,
        pending_selection_wager: null,
      }))
      setPreviewInfo(null)
      setDebugReports([]) // fresh table per question

      // Send the question's PUBLIC fields inline so players/projector can reveal the
      // buzzer straight from the broadcast — no per-device DB round-trip in the critical
      // path (that fetch was the biggest, most erratic source of reveal-timing skew).
      // NB: strip `correct_question` — players must never receive the answer over the wire.
      const q = categories.flatMap(c => c.questions).find(x => x.id === questionId)
      const publicQuestion = q && {
        id: q.id,
        category_id: q.category_id,
        answer: q.answer,
        point_value: q.point_value,
        is_answered: q.is_answered,
        answered_by_team_id: q.answered_by_team_id,
        is_double_tap: q.is_double_tap,
      }

      // For regular questions, record activation time so the answer timer continues
      // from when the buzzer opened (not from when the team buzzed).
      // Also send buzz_opened_at in question_activated so players can show the countdown.
      if (revealAt !== null) {
        // The reveal is scheduled for a shared future instant. buzz_opened_at doubles as
        // the reveal timestamp AND the start of the 25s buzz window, so both stay in sync.
        activationStartTsRef.current = revealAt
        setBuzzOpenedAt(revealAt)
        // Timer is now player-side (10s from buzz) — no host judgeStartTime for regular questions
        broadcastRef.current?.publish('question_activated', {
          question_id: questionId,
          question: publicQuestion,
          buzz_opened_at: revealAt,
          debugTiming: debugTimingMode || undefined,
        })
      } else {
        // Double Tap: no buzz window, selected team auto-buzzes — reveal immediately.
        activationStartTsRef.current = null
        setBuzzOpenedAt(null)
        broadcastRef.current?.publish('question_activated', {
          question_id: questionId,
          question: publicQuestion,
          // Pending team covers host-assigned Double Taps (which can go to any
          // team); player picks always match the current turn team anyway.
          double_tap_team_id: room.pending_selection_team_id ?? currentTurnTeamId,
          debugTiming: debugTimingMode || undefined,
        })
      }
    } else console.error('activateQuestion failed:', error)
  }

  function handleJudge(buzz: Buzz) {
    setJudgmentError('')
    setJudgmentRetry(null)
    setJudgingBuzzId(buzz.id)
    // judgeStartTime already set at activation; no need to fire timer_start since
    // players already have their answer boxes open from the shared buzz window countdown.
  }

  async function deactivateQuestion() {
    const { error } = await supabase
      .from('rooms').update({
        current_question_id: null,
        buzz_opened_at: null,
        pending_question_id: null,
        pending_selection_team_id: null,
        pending_selection_session_id: null,
        pending_selection_claimed_at: null,
        pending_selection_wager: null,
      }).eq('id', roomId)
    if (!error) {
      activationStartTsRef.current = null
      setBuzzOpenedAt(null)
      setRoom(prev => ({
        ...prev,
        current_question_id: null,
        buzz_opened_at: null,
        pending_question_id: null,
        pending_selection_team_id: null,
        pending_selection_session_id: null,
        pending_selection_claimed_at: null,
        pending_selection_wager: null,
      }))
      setDoubleTapWager(null)
      setPendingDeactivation(false)
      broadcastRef.current?.publish('question_deactivated', {})
    } else console.error('deactivateQuestion failed:', error)
  }

  function clearJudging() {
    if (judgmentInFlightRef.current) return
    setJudgmentError('')
    setJudgmentRetry(null)
    setJudgingBuzzId(null)
  }

  async function skipQuestion() {
    if (!activeQuestion) return
    const { error } = await supabase.from('questions')
      .update({ is_answered: true })
      .eq('id', activeQuestion.id)
    if (error) {
      // Bail before touching local state: a board that shows the glass emptied
      // while the row is still unanswered desyncs every client.
      setActionError(`Couldn't skip that question: ${error.message}. Try again.`)
      return
    }
    setActionError('')
    setCategories(prev => prev.map(cat => ({
      ...cat,
      questions: cat.questions.map(q =>
        q.id === activeQuestion.id ? { ...q, is_answered: true } : q
      ),
    })))
    broadcastRef.current?.publish('score_update', {
      teams: teams.map(t => ({ id: t.id, name: t.name, score: scores.get(t.id) ?? t.score })),
      current_question_id: null,
      answered_question_id: activeQuestion.id,
    })
    clearJudging()
    deactivateQuestion()
  }

  async function clearBuzzQueue() {
    if (!activeQuestion) return
    const { error } = await supabase.from('buzzes').delete().eq('question_id', activeQuestion.id)
    if (error) {
      setActionError(`Couldn't clear the buzz queue: ${error.message}. Try again.`)
      return
    }
    setActionError('')
    setBuzzes([])
  }

  async function abortPreview() {
    const { error } = await supabase.from('rooms').update({
      pending_question_id: null,
      pending_selection_team_id: null,
      pending_selection_session_id: null,
      pending_selection_claimed_at: null,
      pending_selection_wager: null,
    }).eq('id', roomId)
    if (error) {
      // Clearing locally while the row still holds the pending selection would
      // strand players on a preview the host thinks is gone.
      setActionError(`Couldn't undo that pick: ${error.message}. Try again.`)
      return
    }
    setActionError('')
    setPreviewInfo(null)
    setDtPendingTeamId(null)
    setDoubleTapWager(null)
    setHostDtPickQ(null)
    setHostWagerInput('')
    setRoom(prev => ({
      ...prev,
      pending_question_id: null,
      pending_selection_team_id: null,
      pending_selection_session_id: null,
      pending_selection_claimed_at: null,
      pending_selection_wager: null,
    }))
    broadcastRef.current?.publish('question_selection_cleared', {})
  }

  function assignTurn(teamId: string | null) {
    setCurrentTurnTeamId(teamId)
    setPreviewInfo(null)
    setDtPendingTeamId(null)
    setDoubleTapWager(null)
    broadcastRef.current?.publish('turn_change', { team_id: teamId })
    broadcastRef.current?.publish('question_selection_cleared', {})
    // Persist turn to DB so page refreshes restore it
    supabase.from('rooms').update({
      current_turn_team_id: teamId,
      pending_question_id: null,
      pending_selection_team_id: null,
      pending_selection_session_id: null,
      pending_selection_claimed_at: null,
      pending_selection_wager: null,
    }).eq('id', roomId).then(() => {})
  }

  async function submitJudgment(buzz: Buzz, outcome: 'correct' | 'wrong') {
    if (!activeQuestion || judgmentInFlightRef.current) return
    judgmentInFlightRef.current = true
    setJudgmentSaving(true)
    setJudgmentError('')
    setJudgmentRetry(outcome)

    const pointValue = doubleTapWager ?? (activeQuestion.point_value ?? 0)
    // Cheers! member: the clue stays live until the whole group is judged
    const cheersGroup = buzz.cheers ? cheersMembers(buzzes, activeQuestion.id) : []
    const isCheers = cheersGroup.length >= 2
    const { data, error } = await supabase.rpc('judge_buzz', {
      p_room_id: roomId,
      p_buzz_id: buzz.id,
      p_outcome: outcome,
      p_points: pointValue,
    })
    const result = data?.[0]

    if (error || !result) {
      const conflict = error?.message?.includes('already judged') ?? false
      const cheersWait = error?.message?.includes('Cheers!') ?? false
      judgmentInFlightRef.current = false
      setJudgmentSaving(false)
      setJudgmentRetry(conflict || cheersWait ? null : outcome)
      setJudgmentError(
        conflict
          ? `${error?.message}. Reload the host screen to use the saved result.`
          : cheersWait
            ? `${error?.message}. Wait for every tied team to answer or run out of time.`
            : "Couldn't confirm that judgment. Retrying is safe and cannot score the buzz twice."
      )
      return
    }

    // Cheers!: once the whole group is judged, the database recorded who picks
    // (earliest correct submission) on the question. Fall back to the same rule
    // locally if that read fails.
    let cheersPicker: string | null = null
    if (isCheers && result.question_done) {
      const { data: qRow } = await supabase.from('questions')
        .select('answered_by_team_id').eq('id', activeQuestion.id).maybeSingle()
      const judged = cheersGroup.map(b => b.id === buzz.id ? { ...b, status: outcome } : b)
      const localPick = judged
        .filter(b => b.status === 'correct')
        .sort((a, b) => (a.response_submitted_at ? new Date(a.response_submitted_at).getTime() : Infinity)
          - (b.response_submitted_at ? new Date(b.response_submitted_at).getTime() : Infinity))[0]?.team_id ?? null
      cheersPicker = qRow ? qRow.answered_by_team_id : localPick
    }

    const updatedScores = new Map([...scores, [buzz.team_id, result.new_score]])
    setScores(updatedScores)
    recordScoreSnapshot(updatedScores)
    setBuzzes(prev => prev.map(b =>
      b.id === buzz.id ? { ...b, status: outcome } : b
    ))

    if (result.question_done) {
      setCategories(prev => prev.map(cat => ({
        ...cat,
        questions: cat.questions.map(q =>
          q.id === activeQuestion.id
            ? {
                ...q,
                is_answered: true,
                answered_by_team_id: isCheers ? cheersPicker : outcome === 'correct' ? buzz.team_id : null,
              }
            : q
        ),
      })))
    }

    if (isCheers) {
      // Each tied team gets its own result; the clue closes only when the
      // database says the whole group is done.
      broadcastRef.current?.publish('score_update', {
        teams: teams.map(t => ({ id: t.id, name: t.name, score: updatedScores.get(t.id) ?? t.score })),
        ...(outcome === 'correct' ? { winning_team_id: buzz.team_id } : { wrong_buzz_id: buzz.id }),
        ...(result.question_done
          ? { current_question_id: null, answered_question_id: activeQuestion.id }
          : {}),
      })
      judgmentInFlightRef.current = false
      setJudgmentSaving(false)
      setJudgmentError('')
      setJudgmentRetry(null)
      clearJudging()
      if (result.question_done && cheersPicker) {
        assignTurn(cheersPicker)
        deactivateQuestion()
      } else if (result.question_done) {
        assignTurn(currentTurnTeamIdRef.current)
        setPendingDeactivation(true)
      }
      return
    }

    broadcastRef.current?.publish('score_update', {
      teams: teams.map(t => ({ id: t.id, name: t.name, score: updatedScores.get(t.id) ?? t.score })),
      ...(outcome === 'correct'
        ? {
            current_question_id: null,
            answered_question_id: activeQuestion.id,
            winning_team_id: buzz.team_id,
          }
        : {
            wrong_buzz_id: buzz.id,
            ...(result.question_done
              ? { current_question_id: null, answered_question_id: activeQuestion.id }
              : {}),
          }),
    })

    judgmentInFlightRef.current = false
    setJudgmentSaving(false)
    setJudgmentError('')
    setJudgmentRetry(null)
    clearJudging()

    if (outcome === 'correct') {
      assignTurn(buzz.team_id)
      deactivateQuestion()
    } else if (result.question_done) {
      // Nobody got it: the pick stays with the team that chose the clue instead of
      // dropping to nobody and making the host hand it out again.
      assignTurn(currentTurnTeamIdRef.current)
      setPendingDeactivation(true)
    }
  }

  async function handleCorrect(buzz: Buzz) {
    await submitJudgment(buzz, 'correct')
  }

  async function handleWrong(buzz: Buzz) {
    await submitJudgment(buzz, 'wrong')
  }

  // ── Final Jeopardy actions ────────────────────────────────

  async function startFinalJeopardy() {
    setFjTransitionError('')
    // Clear any wagers from a previous FJ round
    await supabase.from('wagers').delete().eq('room_id', roomId)

    // Rank teams by current live score; everyone above 0 plays Final Tap
    const ranked = [...teams].sort((a, b) => (scores.get(b.id) ?? b.score) - (scores.get(a.id) ?? a.score))
    const advancing = fjAdvancing(ranked, t => scores.get(t.id) ?? t.score)
    const advancingIds = new Set(advancing.map(t => t.id))
    const eliminated = ranked.filter(t => !advancingIds.has(t.id))

    // Load the Final Tap category + clue before touching the DB. The lookup keys
    // on the null point_value (never "round === 3", which is now a real board)
    // and works for both the current and the legacy storage round.
    const fjCat = await findFinalTapCategory(roomId, 'host')
    const catName = fjCat?.name ?? FINAL_TAP_LABEL
    let loadedQuestion: Question | null = null
    if (fjCat) {
      const { data: q } = await supabase.from('questions').select().eq('id', fjCat.questionId).single()
      loadedQuestion = q ?? null
    }

    if (eliminated.length > 0) {
      await Promise.all(eliminated.map(t =>
        supabase.from('teams').update({ is_active: false }).eq('id', t.id)
      ))
    }
    const { error: roomError } = await supabase.from('rooms').update({
      status: 'final_jeopardy',
      current_question_id: null,
      buzz_opened_at: null,
      current_turn_team_id: null,
      pending_question_id: null,
      pending_selection_team_id: null,
      pending_selection_session_id: null,
      pending_selection_claimed_at: null,
      pending_selection_wager: null,
      final_phase: 'starting',
      final_question_id: null,
      final_response_deadline_at: null,
      final_review_team_id: null,
    }).eq('id', roomId)

    if (roomError) {
      setFjTransitionError("Couldn't start Final Tap. Check your connection and try again.")
      return
    }

    setRoom(prev => ({
      ...prev,
      status: 'final_jeopardy',
      current_question_id: null,
      buzz_opened_at: null,
      final_phase: 'starting',
      final_question_id: null,
      final_response_deadline_at: null,
      final_review_team_id: null,
    }))
    setFjActiveTeamIds(advancingIds)
    setFjCategoryName(catName)
    setFjQuestion(loadedQuestion)
    setFjPhase('starting')
    setIntermissionSnapshots(null)
    // The DB turn was just cleared above; mirror it so no team stays "picking"
    setCurrentTurnTeamId(null)
    broadcastRef.current?.publish('game_state_change', { status: 'final_jeopardy', fj_category: catName, active_team_ids: [...advancingIds] })
  }

  async function openFJWagering() {
    setFjTransitionSaving(true)
    setFjTransitionError('')
    const { error } = await supabase
      .from('rooms')
      .update({ final_phase: 'wager' })
      .eq('id', roomId)
    setFjTransitionSaving(false)
    if (error) {
      setFjTransitionError("Couldn't open wagering. Check your connection and try again.")
      return
    }
    setRoom(prev => ({ ...prev, final_phase: 'wager' }))
    setFjPhase('wager')
    broadcastRef.current?.publish('fj_wager_open', { active_team_ids: [...fjActiveTeamIds] })
  }

  async function revealFJQuestion() {
    if (!fjQuestion) return
    setFjTransitionSaving(true)
    setFjTransitionError('')
    const { data, error } = await supabase.rpc('reveal_final_question', {
      p_room_id: roomId,
      p_question_id: fjQuestion.id,
    })
    setFjTransitionSaving(false)
    const revealed = data?.[0]
    if (error || !revealed) {
      setFjTransitionError("Couldn't reveal the Final question. Retrying will not restart the timer.")
      return
    }
    const deadline = new Date(revealed.response_deadline_at).getTime()
    const startTs = deadline - 90_000
    setFjPhase('question')
    setFjResponseDeadline(deadline)
    setRoom(prev => ({
      ...prev,
      final_phase: 'question',
      final_question_id: revealed.question_id,
      final_response_deadline_at: revealed.response_deadline_at,
      final_review_team_id: null,
    }))
    broadcastRef.current?.publish('fj_question_revealed', {
      question_id: revealed.question_id,
      start_ts: startTs,
      response_deadline_at: deadline,
      duration: 90,
    })
  }

  async function persistFinalReviewTeam(teamId: string | null) {
    const { error } = await supabase
      .from('rooms')
      .update({ final_phase: 'review', final_review_team_id: teamId })
      .eq('id', roomId)
    if (error) {
      setFjTransitionError("Couldn't save the next review team. Refreshing the host will recover the first unjudged team.")
      return false
    }
    setRoom(prev => ({ ...prev, final_phase: 'review', final_review_team_id: teamId }))
    setFjTransitionError('')
    return true
  }

  async function submitFJJudgment(wager: Wager, outcome: 'correct' | 'wrong') {
    if (fjJudgmentInFlightRef.current) return
    fjJudgmentInFlightRef.current = true
    setFjJudgmentSaving(true)
    setFjJudgmentError('')
    setFjJudgmentRetry(outcome)

    const revealOrder  = fjRevealOrder
    const wagerList    = fjWagers
    const reviewIdx    = fjReviewIdx
    const { data, error } = await supabase.rpc('judge_final_wager', {
      p_room_id: roomId,
      p_wager_id: wager.id,
      p_outcome: outcome,
    })
    const result = data?.[0]

    if (error || !result) {
      const conflict = error?.message?.includes('already judged') ?? false
      fjJudgmentInFlightRef.current = false
      setFjJudgmentSaving(false)
      setFjJudgmentRetry(conflict ? null : outcome)
      setFjJudgmentError(
        conflict
          ? `${error?.message}. Reload the host screen to use the saved result.`
          : "Couldn't confirm that judgment. Retrying is safe and cannot score the wager twice."
      )
      return
    }

    const updatedScores = new Map([...scores, [wager.team_id, result.new_score]])
    setScores(updatedScores)
    setFjWagers(prev => prev.map(w =>
      w.id === wager.id ? { ...w, status: outcome } : w
    ))
    broadcastRef.current?.publish('fj_answer_judged', {
      team_id: wager.team_id,
      status: outcome,
      wager: result.wager_amount,
      new_score: result.new_score,
    })

    fjJudgmentInFlightRef.current = false
    setFjJudgmentSaving(false)
    setFjJudgmentError('')
    setFjJudgmentRetry(null)

    const nextIdx = reviewIdx + 1
    if (nextIdx >= revealOrder.length) {
      await finishGame()
    } else {
      const nextId = revealOrder[nextIdx]
      await persistFinalReviewTeam(nextId)
      setFjReviewIdx(nextIdx)
      const nextWager = wagerList.find(w => w.team_id === nextId)
      broadcastRef.current?.publish('fj_answer_reveal', { team_id: nextId, team_name: teamName(nextId), response: nextWager?.response ?? null })
    }
  }

  async function handleFJCorrect(wager: Wager) {
    await submitFJJudgment(wager, 'correct')
  }

  async function handleFJWrong(wager: Wager) {
    await submitFJJudgment(wager, 'wrong')
  }

  // A team in the reveal order with NO wager row (players never locked one in —
  // dead phone, wifi drop, walked out) would otherwise strand the review on
  // "Loading review…" with no way forward. Skip them: no score change, move on.
  async function skipFJTeam() {
    const nextIdx = fjReviewIdx + 1
    if (nextIdx >= fjRevealOrder.length) {
      await finishGame()
    } else {
      const nextId = fjRevealOrder[nextIdx]
      await persistFinalReviewTeam(nextId)
      setFjReviewIdx(nextIdx)
      const nextWager = fjWagers.find(w => w.team_id === nextId)
      broadcastRef.current?.publish('fj_answer_reveal', { team_id: nextId, team_name: teamName(nextId), response: nextWager?.response ?? null })
    }
  }

  // Escape hatch for rooms whose content never had a Final Tap question (e.g. a
  // content file the importer couldn't read a final block from): any collected
  // wagers can never be judged, so clear them and finish on current scores.
  async function endFinalTapWithoutQuestion() {
    await supabase.from('wagers').delete().eq('room_id', roomId)
    setFjWagers([])
    setFjWagerStatus(new Map())
    await finishGame()
  }

  async function finishGame() {
    if (gameFinishInFlightRef.current) return
    gameFinishInFlightRef.current = true
    setGameFinishSaving(true)
    setGameFinishError('')

    const { data, error } = await supabase.rpc('finish_game', { p_room_id: roomId })
    if (error || !data) {
      gameFinishInFlightRef.current = false
      setGameFinishSaving(false)
      setGameFinishError(
        error?.message === 'A Final wager still needs judgment'
          ? error.message
          : "Couldn't confirm game over. Retrying is safe and will not change any scores."
      )
      return
    }

    const finalScores = new Map(data.map(row => [row.team_id, row.final_score]))
    setScores(finalScores)
    // One last chart step so the end-of-game score map shows the Final Tap swings
    recordScoreSnapshot(finalScores, 'Final Tap')
    setRoom(prev => ({
      ...prev,
      status: 'finished',
      current_question_id: null,
      buzz_opened_at: null,
      final_phase: 'done',
      final_review_team_id: null,
    }))
    setFjPhase('done')
    broadcastRef.current?.publish('game_over', {
      scores: data.map(row => ({ id: row.team_id, name: row.team_name, score: row.final_score })),
    })

    gameFinishInFlightRef.current = false
    setGameFinishSaving(false)
    setGameFinishError('')
  }

  async function commitScoreEdit(teamId: string) {
    const parsed = parseInt(editingScoreValue)
    setEditingScoreTeamId(null)
    if (isNaN(parsed)) return
    const { error } = await supabase.from('teams').update({ score: parsed }).eq('id', teamId)
    if (error) {
      // Never broadcast a score the database did not accept.
      setActionError(`Score change didn't save: ${error.message}. Try again.`)
      return
    }
    setActionError('')
    const updatedScores = new Map([...scores, [teamId, parsed]])
    setScores(updatedScores)
    broadcastRef.current?.publish('score_update', { teams: teams.map(t => ({ id: t.id, name: t.name, score: updatedScores.get(t.id) ?? t.score })) })
  }

  // Remove a team from the game entirely. The database function deletes the
  // team and everything that points at it in one authorized transaction (and
  // refuses at the same moments kickBlockedReason greys the button out), then
  // every screen is told so the kicked phones leave and the rest drop the team.
  // `auto` = the empty-team sweep, not the host's ✕: no confirm UI to touch, and a
  // refusal stays quiet (the sweep simply retries once play is idle).
  // `block` = Block team: the same removal plus a block on every phone on it
  // (host_block_team), so they can't rejoin this game.
  async function kickTeam(team: Team, auto = false, block = false): Promise<boolean> {
    if (!auto) {
      setKickConfirmTeamId(null)
      setKickingTeamId(team.id)
    }
    let blockedDevices: string[] = []
    let result
    if (block) {
      result = await supabase.rpc('host_block_team', { p_team_id: team.id })
      blockedDevices = result.data?.[0]?.blocked_devices ?? []
    } else {
      result = await supabase.rpc('kick_team', { p_team_id: team.id })
    }
    const { data, error } = result
    if (!auto) setKickingTeamId(null)
    if (error) {
      if (!auto) setActionError(`Couldn't remove ${team.name}: ${error.message}`)
      else console.warn(`[empty-team sweep] couldn't remove ${team.name}: ${error.message}`)
      return false
    }
    setActionError('')
    const turnCleared = data?.[0]?.turn_cleared ?? false

    const remaining = teams.filter(t => t.id !== team.id)
    setTeams(remaining)
    onTeamRemoved(team.id)
    setScores(prev => { const m = new Map(prev); m.delete(team.id); return m })
    setEditingScoreTeamId(prev => (prev === team.id ? null : prev))
    setFjActiveTeamIds(prev => { const s = new Set(prev); s.delete(team.id); return s })
    setFjWagers(prev => prev.filter(w => w.team_id !== team.id))
    setFjWagerStatus(prev => { const m = new Map(prev); m.delete(team.id); return m })

    if (block) {
      broadcastRef.current?.publish('player_blocked', { device_ids: blockedDevices, team_id: team.id, team_name: team.name })
      setBlocksVersion(v => v + 1)
    }
    setManageTeamId(prev => (prev === team.id ? null : prev))
    broadcastRef.current?.publish('team_kicked', { team_id: team.id, team_name: team.name })

    // The kicked team held the pick: a null turn blocks every board, so hand it
    // to the top remaining team rather than wait for the host to notice.
    if ((turnCleared || currentTurnTeamId === team.id) && isRegularRoundStatus(room.status)) {
      const next = [...remaining]
        .sort((a, b) => (scores.get(b.id) ?? b.score) - (scores.get(a.id) ?? a.score))[0]
      assignTurn(next?.id ?? null)
    }
    return true
  }

  async function showRoundIntermission() {
    // The full per-judgment history is the chart's story. Fallback: if nothing was
    // recorded (shouldn't happen in a played round), snapshot the current scores.
    let snapshots = scoreHistoryRef.current
    if (snapshots.length === 0) {
      const round = statusToRound(room.status)
      snapshots = [{
        label: round === null ? 'Round' : roundLabel(round),
        scores: teams.map(t => ({ team_id: t.id, score: scores.get(t.id) ?? t.score })),
      }]
      scoreHistoryRef.current = snapshots
      await supabase.from('rooms').update({ score_snapshots: snapshots }).eq('id', roomId)
    }
    setIntermissionSnapshots(snapshots)
    broadcastRef.current?.publish('round_intermission', { snapshots })
  }

  // End-of-game score map — same chart, shown over the winner/podium screens on
  // every surface until the host closes it.
  function showFinalScoreMap() {
    const snapshots = scoreHistoryRef.current.length > 0
      ? scoreHistoryRef.current
      : [{
          label: 'Final',
          scores: teams.map(t => ({ team_id: t.id, score: scores.get(t.id) ?? t.score })),
        }]
    setIntermissionSnapshots(snapshots)
    broadcastRef.current?.publish('round_intermission', { snapshots })
  }

  function closeScoreMap() {
    setIntermissionSnapshots(null)
    broadcastRef.current?.publish('intermission_closed', {})
  }

  function devShowGraph() {
    if (teams.length === 0) { alert('DEV: No teams in this room yet — join some first.'); return }
    // Use the real history when the round has one; otherwise synthesize a dramatic
    // random-walk story ending at the real current scores, so the chart can be
    // previewed without judging 15 questions. Fake data is display-only — it is
    // never written to scoreHistoryRef or the DB.
    let snapshots = scoreHistoryRef.current
    if (snapshots.length < 2) {
      const STEPS = 10
      const finals  = new Map(teams.map(t => [t.id, scores.get(t.id) ?? t.score]))
      const running = new Map(teams.map(t => [t.id, 0]))
      snapshots = Array.from({ length: STEPS }, (_, idx) => {
        const i = idx + 1
        teams.forEach(t => {
          const target = finals.get(t.id) ?? 0
          const cur    = running.get(t.id) ?? 0
          const drift  = (target - cur) / (STEPS - i + 1)
          const noise  = (Math.random() - 0.5) * 500
          running.set(t.id, i === STEPS ? target : Math.round((cur + drift + noise) / 50) * 50)
        })
        return {
          label: `#${i}`,
          scores: teams.map(t => ({ team_id: t.id, score: running.get(t.id) ?? 0 })),
        }
      })
    }
    setIntermissionSnapshots(snapshots)
    broadcastRef.current?.publish('round_intermission', { snapshots })
  }

  // ── Round-start category reveal ───────────────────────────
  // The first round also offers the rules before play, even without descriptions.
  // Later rounds only need an intro if there are descriptions. sessionStorage remembers a
  // finished/skipped intro (and mid-intro progress) so a same-tab refresh
  // resumes instead of re-blanking boards; a question in flight always wins.
  //
  // Clients keep every header hidden at round start until they hear a verdict, so
  // the host must ALWAYS give one: the intro opening, or `done` for a round with
  // no intro (no descriptions, already finished, already in play).
  function introDecision(round: number): 'open' | 'skip' | 'unknown' {
    const cats = categories.filter(c => c.round === round)
    if (cats.length === 0) return 'unknown' // board still loading
    if (round !== FIRST_ROUND && !cats.some(c => c.description)) return 'skip'
    if (sessionStorage.getItem(`catRevealDone:${roomId}:${round}`)) return 'skip'
    if (cats.some(c => c.questions.some(q => q.is_answered))) return 'skip' // mid-round refresh
    // A question already previewed/active means the round has really started —
    // never open the intro panel over live play (host rejoining on a new device)
    if (room.current_question_id || room.pending_question_id) return 'skip'
    return 'open'
  }
  const announcedSkipRoundRef = useRef<string | null>(null)
  useEffect(() => {
    const round = statusToRound(room.status)
    if (round === null) {
      if (catRevealRound !== null) setCatRevealRound(null)
      return
    }
    if (catRevealRound === round) return
    const decision = introDecision(round)
    if (decision === 'skip') {
      // Once per round: release any client holding its headers for a verdict
      const key = `${room.status}`
      if (announcedSkipRoundRef.current !== key) {
        announcedSkipRoundRef.current = key
        broadcastRef.current?.publish('category_reveal', { round, revealed_ids: [], done: true })
      }
      return
    }
    if (decision !== 'open') return
    const cats = categories.filter(c => c.round === round)
    const resumed = Math.min(
      parseInt(sessionStorage.getItem(`catRevealProg:${roomId}:${round}`) ?? '0', 10) || 0,
      cats.length
    )
    setGuideStep(-1)
    setCatRevealRound(round)
    setCatRevealCount(resumed)
  }, [room.status, categories]) // eslint-disable-line react-hooks/exhaustive-deps

  const catRevealCats = catRevealRound != null
    ? categories.filter(c => c.round === catRevealRound)
    : []

  // Answer to `category_reveal_sync` (refreshed each render — read via ref from
  // the channel subscription). 'unknown'/'open' stay silent: the opener effect
  // above is about to broadcast the real state itself.
  const replyRevealSyncRef = useRef<() => void>(() => {})
  replyRevealSyncRef.current = () => {
    const round = statusToRound(room.status)
    if (round === null) return
    if (catRevealRound === round) {
      broadcastRef.current?.publish('category_reveal', {
        round,
        guideStep,
        revealed_ids: catRevealCats.slice(0, catRevealCount).map(c => c.id),
        done: false,
      })
    } else if (introDecision(round) === 'skip') {
      broadcastRef.current?.publish('category_reveal', { round, revealed_ids: [], done: true })
    }
  }

  // While the intro is open, re-broadcast the current revealed set every few
  // seconds — a phone or projector that refreshed mid-intro (and so defaulted
  // to a fully-revealed board) re-blanks and re-gates within one beat.
  useEffect(() => {
    if (catRevealRound == null) return
    replyRevealSyncRef.current()
    const timer = setInterval(() => replyRevealSyncRef.current(), 5000)
    return () => clearInterval(timer)
  }, [catRevealRound, catRevealCount, guideStep])

  // Every broadcast carries the FULL revealed set (idempotent) so a client that
  // missed an earlier event heals on the next one.
  function revealNextCategory() {
    if (catRevealRound == null) return
    const next = Math.min(catRevealCount + 1, catRevealCats.length)
    setCatRevealCount(next)
    sessionStorage.setItem(`catRevealProg:${roomId}:${catRevealRound}`, String(next))
  }

  function finishCategoryReveal() {
    if (catRevealRound == null) return
    sessionStorage.setItem(`catRevealDone:${roomId}:${catRevealRound}`, '1')
    sessionStorage.removeItem(`catRevealProg:${roomId}:${catRevealRound}`)
    broadcastRef.current?.publish('category_reveal', {
      round: catRevealRound,
      revealed_ids: catRevealCats.map(c => c.id),
      done: true,
    })
    setCatRevealRound(null)
    setCatRevealCount(0)
  }

  // Advance from the current regular round to the next one (Round 1 → 2, 2 → 3).
  // Round 3 → Final Tap goes through startFinalJeopardy, which also handles
  // elimination. One implementation for every transition:
  //  - the in-flight ref + disabled button absorb a double tap;
  //  - the UPDATE carries a status precondition, so even if a second call slipped
  //    through with stale local state it could not move the room two rounds;
  //  - nothing local changes and nothing is broadcast until the DB confirms.
  async function beginNextRound() {
    const fromStatus = room.status
    const next = nextStatusAfter(fromStatus)
    if (!next || next === 'final_jeopardy' || roundTransitionInFlightRef.current) return
    roundTransitionInFlightRef.current = true
    setRoundTransitionSaving(true)
    setRoundTransitionError('')
    // Capture turn assignment before the async gap so it doesn't go stale
    const firstTeamId = currentTurnTeamId

    const { data, error } = await supabase
      .from('rooms')
      .update({
        status: next,
        current_question_id: null,
        buzz_opened_at: null,
        pending_question_id: null,
        pending_selection_team_id: null,
        pending_selection_session_id: null,
        pending_selection_claimed_at: null,
        pending_selection_wager: null,
      })
      .eq('id', roomId)
      .eq('status', fromStatus)
      .select('status')

    roundTransitionInFlightRef.current = false
    setRoundTransitionSaving(false)

    if (error) {
      setRoundTransitionError(`Couldn't start ${roundLabel(statusToRound(next)!)}: ${error.message}. Nothing changed — try again.`)
      return
    }
    if (!data || data.length === 0) {
      // Precondition failed: the room is no longer in the round we thought. Never
      // broadcast a status the database did not just write — resync instead.
      const { data: fresh } = await supabase.from('rooms').select().eq('id', roomId).single()
      if (fresh) setRoom(fresh)
      setRoundTransitionError('The room had already moved on, so nothing was changed. The screen has been refreshed.')
      return
    }

    setIntermissionSnapshots(null)
    setManualRoundEnd(false)
    setPreviewInfo(null)
    setDtPendingTeamId(null)
    setDoubleTapWager(null)
    setRoom(prev => ({
      ...prev,
      status: next,
      current_question_id: null,
      buzz_opened_at: null,
      pending_question_id: null,
      pending_selection_team_id: null,
      pending_selection_session_id: null,
      pending_selection_claimed_at: null,
      pending_selection_wager: null,
    }))
    broadcastRef.current?.publish('game_state_change', { status: next })
    assignTurn(firstTeamId)
  }

  // Host decision to end the round early (clues still on the board). Two taps
  // on purpose: this link, then the normal "Show Scores & Start …" button.
  function endRoundEarly() {
    if (activeQuestion || room.pending_question_id) return
    setManualRoundEnd(true)
  }

  // ── Derived ───────────────────────────────────────────────

  const activeQuestion = categories.flatMap(c => c.questions)
    .find(q => q.id === room.current_question_id) ?? null

  const judgingBuzz = judgingBuzzId
    ? buzzes.find(b => b.id === judgingBuzzId) ?? null
    : null

  const pendingBuzzes = buzzes.filter(b => b.status === 'pending')

  function teamName(teamId: string) {
    return teams.find(t => t.id === teamId)?.name ?? 'Unknown'
  }

  const sortedTeams    = [...teams].sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0))
  // When a kick is not allowed (mirrors the checks inside kick_team). Null = allowed.
  const kickBlockedReason: string | null =
    room.status === 'finished' || fjPhase === 'done' ? 'The game is over'
    : fjPhase === 'question' || fjPhase === 'review' ? 'Wait until the Final Tap review is done'
    : activeQuestion || previewInfo || dtPendingTeamId || room.pending_question_id ? 'Finish or clear the current clue first'
    : null
  // Everyone on a team left → drop it once play is idle (see useEmptyTeamSweep)
  useEmptyTeamSweep({
    enabled: true,
    teams,
    blocked: kickBlockedReason !== null || kickingTeamId !== null,
    remove: team => kickTeam(team, true),
  })
  // Playable boards only — the Final Tap category (round 4 today, round 3 in
  // rooms imported before Round 3 existed) never appears in the question list.
  const boardCategories = regularCategories(categories)
  const roundLists = REGULAR_ROUNDS
    .map(def => ({ def, cats: boardCategories.filter(c => c.round === def.round) }))
    .filter(r => r.cats.length > 0)
  const activeRound = statusToRound(room.status)
  const activeRoundCats = activeRound === null ? [] : boardCategories.filter(c => c.round === activeRound)
  // Natural finish (every glass empty) OR the host ended the round early
  const activeRoundComplete = activeRound !== null && (
    manualRoundEnd ||
    (activeRoundCats.length > 0 && activeRoundCats.every(cat => cat.questions.every(q => q.is_answered)))
  )
  // What follows this round: "Round 2" / "Round 3" / "Final Tap"
  const activeRoundIsLast = activeRound !== null && isLastRegularRound(activeRound)
  const nextLabel = activeRound === null ? FINAL_TAP_LABEL : nextPhaseLabel(activeRound)

  // Cheers! group on the live clue (database-decided). Listed in reverse tap
  // order so the default judging order builds up to the first tapper.
  const cheersGroup    = cheersMembers(buzzes, room.current_question_id)
  const cheersIds      = new Set(cheersGroup.map(b => b.id))
  const cheersPending  = cheersGroup.some(b => b.status === 'pending')
  const cheersUnlocked = cheersJudgingUnlocked(cheersGroup, nowMs)
  const queueOrder     = cheersGroup.length > 0
    ? [...[...cheersGroup].reverse(), ...buzzes.filter(b => !cheersIds.has(b.id))]
    : buzzes
  // The regular queue waits until the Cheers! group is fully judged
  const nextUpId = cheersPending ? null : buzzes.find(b => b.status === 'pending' && !cheersIds.has(b.id))?.id ?? null
  const judgingLocked = !!judgingBuzz && cheersIds.has(judgingBuzz.id) && !cheersUnlocked

  // ── Render ───────────────────────────────────────────────

  return (
    <div className="ti-console h-screen flex overflow-hidden">

      {/* ── Failed host action ───────────────────────────── */}
      {actionError && (
        <div role="alert"
          className="fixed top-4 left-1/2 -translate-x-1/2 rounded-xl border border-red-500/60 bg-red-950/95 px-5 py-3 shadow-2xl flex items-center gap-4"
          style={{ zIndex: 60, maxWidth: '90vw' }}>
          <p className="text-sm font-semibold text-red-100">{actionError}</p>
          <button
            onClick={() => setActionError('')}
            className="shrink-0 rounded-lg bg-red-200 px-3 py-1 text-sm font-black text-red-950 hover:bg-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ── Double Tap selected notification ─────────────── */}
      {dtPendingTeamId && !previewInfo && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 bg-amber-500 text-gray-950 px-6 py-3 rounded-2xl font-black text-lg shadow-2xl animate-pulse flex items-center gap-3">
          <span>🍺</span>
          <span>DOUBLE TAP! — {teams.find(t => t.id === dtPendingTeamId)?.name ?? 'A team'} is wagering</span>
          <button
            onClick={abortPreview}
            className="ml-2 rounded-lg bg-gray-950/15 px-3 py-1 text-sm hover:bg-gray-950/25"
          >
            Undo Pick
          </button>
        </div>
      )}

      {/* ── Left: scores + question list ─────────────────── */}
      <div className="w-5/12 border-r border-gray-800 flex flex-col overflow-hidden">

        {/* Scores */}
        <div className="shrink-0 bg-gray-900 border-b border-gray-800 px-4 py-3">
          <div className="ti-console-tools flex items-center justify-between mb-2">
            <p className="ti-title">Scoreboard</p>
            <div className="flex items-center gap-3">
              <button
                onClick={toggleCheers}
                disabled={cheersEnabled === null || cheersSaving}
                className={`text-xs font-bold px-2 py-0.5 rounded-full border transition-colors disabled:opacity-50 ${
                  cheersEnabled ? 'border-amber-400 text-amber-300 bg-amber-400/10' : 'border-gray-700 text-gray-500 hover:text-gray-300'
                }`}
                title={`Cheers! tie rule: teams within ${CHEERS_WINDOW_MS} ms of the first buzz all answer. Applies to buzzes after the switch.`}
              >
                🥂 Cheers! {cheersEnabled === null ? '…' : cheersEnabled ? 'ON' : 'OFF'}
              </button>
              {import.meta.env.DEV && !fjPhase && (
                <>
                  <button
                    onClick={devShowGraph}
                    className="text-xs text-pink-500 hover:text-pink-300 transition-colors"
                    title="DEV: test score graph"
                  >
                    ⚡ Graph
                  </button>
                  <button
                    onClick={startFinalJeopardy}
                    className="text-xs text-purple-500 hover:text-purple-300 transition-colors"
                    title="DEV: skip to Final Tap"
                  >
                    ⚡ FT
                  </button>
                  <button
                    onClick={() => setDebugTimingMode(v => !v)}
                    className={`text-xs transition-colors ${debugTimingMode ? 'text-green-400 hover:text-green-300' : 'text-gray-600 hover:text-gray-400'}`}
                    title="DEV: players self-report buzzer reveal timing on next question"
                  >
                    🔬 Timing {debugTimingMode ? 'ON' : 'OFF'}
                  </button>
                </>
              )}
              {newGameConfirm ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-gray-400">Sure?</span>
                  <button
                    onClick={async () => {
                      setNewGameConfirm(false)
                      broadcastRef.current?.publish('lobby_closed', {})
                      await supabase.from('rooms').update({ status: 'finished' }).eq('id', roomId)
                      window.location.reload()
                    }}
                    className="text-xs text-red-400 hover:text-red-300 font-semibold transition-colors"
                  >Yes</button>
                  <button
                    onClick={() => setNewGameConfirm(false)}
                    className="text-xs text-gray-600 hover:text-gray-400 transition-colors"
                  >Cancel</button>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => void onSignOut()}
                    className="text-xs text-gray-600 hover:text-gray-400 transition-colors"
                  >
                    Sign out
                  </button>
                  <button
                    onClick={() => setNewGameConfirm(true)}
                    className="text-xs text-gray-600 hover:text-red-400 transition-colors"
                  >
                    New Game
                  </button>
                </div>
              )}
            </div>
          </div>
          <div className={`space-y-1 overflow-y-auto ${manageTeamId ? 'max-h-96' : 'max-h-48'}`}>
            {sortedTeams.map((team, i) => (
              <div key={team.id}>
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-700 w-4 text-right shrink-0">{i + 1}</span>
                <button
                  type="button"
                  onClick={() => setManageTeamId(id => id === team.id ? null : team.id)}
                  title="Players, rename, remove or block"
                  className={`text-sm flex-1 truncate text-left hover:underline ${team.id === currentTurnTeamId ? 'text-yellow-400 font-bold' : 'text-gray-300'}`}
                >
                  {team.name}
                </button>
                {kickConfirmTeamId === team.id ? (
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-xs text-red-300">Remove from game?</span>
                    <button
                      onClick={() => void kickTeam(team)}
                      className="text-xs text-red-400 hover:text-red-300 font-semibold transition-colors"
                    >Yes</button>
                    <button
                      onClick={() => setKickConfirmTeamId(null)}
                      className="text-xs text-gray-600 hover:text-gray-400 transition-colors"
                    >Cancel</button>
                  </div>
                ) : (<>
                {editingScoreTeamId === team.id ? (
                  <input
                    autoFocus
                    type="number"
                    value={editingScoreValue}
                    onChange={e => setEditingScoreValue(e.target.value)}
                    onBlur={() => commitScoreEdit(team.id)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') commitScoreEdit(team.id)
                      if (e.key === 'Escape') setEditingScoreTeamId(null)
                    }}
                    className="w-16 bg-gray-800 text-yellow-400 font-mono text-sm font-bold text-right rounded px-1 outline-none focus:ring-1 focus:ring-yellow-400 tabular-nums"
                  />
                ) : (
                  <button
                    onClick={() => { setEditingScoreTeamId(team.id); setEditingScoreValue(String(scores.get(team.id) ?? 0)) }}
                    className={`font-mono text-sm font-bold tabular-nums hover:underline ${
                      (scores.get(team.id) ?? 0) < 0 ? 'text-red-400' : 'text-yellow-400'
                    }`}
                    title="Click to adjust score"
                  >
                    {scores.get(team.id) ?? 0}
                  </button>
                )}
                <button
                  onClick={() => assignTurn(team.id === currentTurnTeamId ? null : team.id)}
                  className={`text-xs px-1.5 py-0.5 rounded transition-colors shrink-0 ${
                    team.id === currentTurnTeamId
                      ? 'bg-yellow-400 text-gray-950 font-bold'
                      : 'text-gray-600 hover:text-yellow-400'
                  }`}
                >
                  {team.id === currentTurnTeamId ? 'picking' : 'give'}
                </button>
                <button
                  onClick={() => setKickConfirmTeamId(team.id)}
                  disabled={kickBlockedReason != null || kickingTeamId != null}
                  title={kickBlockedReason ?? `Remove ${team.name} from the game`}
                  className="text-xs px-1 shrink-0 text-gray-700 hover:text-red-400 disabled:opacity-30 disabled:hover:text-gray-700 transition-colors"
                >
                  {kickingTeamId === team.id ? '…' : '✕'}
                </button>
                </>)}
              </div>
              {manageTeamId === team.id && (
                <TeamManagePanel
                  team={team}
                  blockedReason={kickBlockedReason}
                  publish={(event, data) => { void broadcastRef.current?.publish(event, data) }}
                  onRenamed={t => setTeams(prev => prev.map(x => x.id === t.id ? { ...x, name: t.name } : x))}
                  onBlockTeam={async () => { await kickTeam(team, false, true) }}
                  onBlocksChanged={() => setBlocksVersion(v => v + 1)}
                />
              )}
              </div>
            ))}
          </div>
          <BlockedList
            roomId={room.id}
            refreshKey={blocksVersion}
            publish={(event, data) => { void broadcastRef.current?.publish(event, data) }}
          />
        </div>

        {/* Question list */}
        <div className="ti-clue-list flex-1 overflow-y-auto p-4">
          {roundLists.map(r => (
              <div key={r.def.status} className="mb-6">
                <p className={`text-xs uppercase tracking-widest mb-3 font-semibold ${
                  r.def.round === activeRound ? 'text-yellow-400' : 'text-gray-500'}`}>
                  {r.def.label}{r.def.round === activeRound ? ' — now playing' : ''}
                </p>
                {r.cats.map(cat => (
                  <div key={cat.id} className="mb-4">
                    <div className="mb-1.5">
                      <p className="ti-clue-label">{cat.name}</p>
                      {cat.description && (
                        <p className="text-xs text-gray-400 leading-snug mt-0.5">{cat.description}</p>
                      )}
                    </div>
                    <div className="space-y-1">
                      {cat.questions.map(q => {
                        const isActive   = q.id === room.current_question_id
                        const isAnswered = q.is_answered
                        return (
                          <button
                            key={q.id}
                            onClick={() => !isAnswered && !isActive && catRevealRound == null && hostPreviewQuestion(q)}
                            disabled={isAnswered || isActive || catRevealRound != null}
                            className={`w-full text-left px-3 py-2 rounded-lg text-xs transition-colors ${
                              isAnswered
                                ? 'bg-gray-900/50 text-gray-700 line-through cursor-default'
                                : isActive
                                  ? 'bg-yellow-400 text-gray-950 font-bold cursor-default'
                                  : catRevealRound != null
                                    // locked during the intros — look locked, not just act locked
                                    ? 'bg-gray-800/40 text-gray-600 cursor-default'
                                    : 'bg-gray-800 hover:bg-gray-700 text-white'
                            }`}
                          >
                            <span className="font-mono mr-2 opacity-60">{q.point_value}</span>
                            {q.is_double_tap && <span className="mr-1">🍺</span>}
                            {q.answer.length > 60 ? q.answer.slice(0, 60) + '…' : q.answer}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ))}
        </div>
      </div>

      {/* ── Right: active question / judging / FJ ────────── */}
      <div className="w-7/12 p-5 flex flex-col gap-4 overflow-y-auto">
        {catRevealRound != null && !activeQuestion && !judgingBuzz && !room.pending_question_id ? (
          // ── Round-start category intros — read each aloud as it reveals ──
          // (a question somehow in flight always outranks the intro panel, so
          // judging can never be hidden behind it)
          <div className="flex-1 flex flex-col gap-4 p-5 overflow-y-auto">
            {catRevealRound === FIRST_ROUND && catRevealCount === 0 && (
              <RulesGuide step={guideStep} onChange={setGuideStep} />
            )}
            <div hidden={guideStep >= 0} className="space-y-4">
            <div className="text-center">
              <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                Round {catRevealRound} — Category Intros
              </p>
              <p className="text-xl font-black text-white">Reveal, then read it out</p>
              <p className="text-gray-500 text-xs mt-1">Each click pops the next category onto every screen</p>
            </div>
            <div className="space-y-2">
              {catRevealCats.map((cat, i) => {
                const revealed = i < catRevealCount
                const isNext   = i === catRevealCount
                return (
                  <div key={cat.id} className={`rounded-xl px-4 py-3 border ${
                    revealed ? 'bg-gray-900 border-gray-800'
                      : isNext ? 'bg-yellow-400/10 border-yellow-400/40'
                      : 'bg-gray-900/40 border-gray-800/50 opacity-50'
                  }`}>
                    <p className={`font-black ${revealed ? 'text-white' : isNext ? 'text-yellow-400' : 'text-gray-500'}`}>
                      {revealed ? '✓ ' : isNext ? '▶ ' : ''}{cat.name}
                    </p>
                    {cat.description && (
                      <p className="text-gray-400 text-sm mt-1 leading-snug">{cat.description}</p>
                    )}
                  </div>
                )
              })}
            </div>
            {catRevealCount < catRevealCats.length && catRevealCats.some(c => c.description) ? (
              <button
                onClick={revealNextCategory}
                className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors"
              >
                Reveal “{catRevealCats[catRevealCount]?.name}” →
              </button>
            ) : (
              <button
                onClick={finishCategoryReveal}
                className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors"
              >
                To the board →
              </button>
            )}
            {catRevealCount < catRevealCats.length && catRevealCats.some(c => c.description) && (
              <ConfirmAction
                onConfirm={finishCategoryReveal}
                prompt="Skip the rest of the intros?"
                confirmLabel="Skip"
                className="text-xs text-gray-600 hover:text-gray-400 transition-colors"
              >
                Skip intros — show the whole board
              </ConfirmAction>
            )}
            </div>
          </div>
        ) : intermissionSnapshots ? (
          // ── Score map — round intermission or end-of-game recap ──
          <div className="flex-1 flex flex-col gap-4 p-5">
            <div className="text-center">
              <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                {room.status === 'finished' ? 'Final Standings'
                  : activeRound !== null ? `${roundLabel(activeRound)} Complete`
                  : 'Round Complete'}
              </p>
              <p className="ti-title">Score history</p>
              <p className="text-gray-500 text-xs mt-1">{room.status === 'finished' ? 'Players choose their own view on their phones' : 'Players are seeing this on their phones'}</p>
            </div>
            <div className="flex-1 min-h-0">
              <ScoreHistoryChart
                snapshots={intermissionSnapshots}
                teamNames={new Map(teams.map(t => [t.id, t.name]))}
                teamIds={teams.map(t => t.id)}
              />
            </div>
            {activeRoundIsLast ? (
              <div className="space-y-2">
                {fjTransitionError && <p className="text-red-400 text-sm text-center">{fjTransitionError}</p>}
                <button
                  onClick={startFinalJeopardy}
                  className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors"
                >
                  Start {FINAL_TAP_LABEL} →
                </button>
              </div>
            ) : room.status === 'finished' ? (
              <button
                onClick={closeScoreMap}
                className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors"
              >
                Back to Results →
              </button>
            ) : (
              <div className="space-y-2">
                <div className="w-full space-y-1">
                  <p className="text-xs text-gray-600 uppercase tracking-wider mb-1">First pick for {nextLabel}</p>
                  {sortedTeams.map(team => (
                    <button
                      key={team.id}
                      onClick={() => assignTurn(
                        team.id === currentTurnTeamId ? null : team.id
                      )}
                      className={`w-full px-4 py-2 rounded-xl text-sm font-bold transition-colors flex items-center justify-between ${
                        team.id === currentTurnTeamId
                          ? 'bg-yellow-400 text-gray-950'
                          : 'bg-gray-800 hover:bg-gray-700 text-white'
                      }`}
                    >
                      <span>{team.name}</span>
                      <span className="font-mono text-xs opacity-70">{scores.get(team.id) ?? 0}</span>
                    </button>
                  ))}
                </div>
                {roundTransitionError && (
                  <p role="alert" className="text-red-400 text-sm text-center">{roundTransitionError}</p>
                )}
                <button
                  onClick={beginNextRound}
                  disabled={roundTransitionSaving}
                  className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 disabled:opacity-50 disabled:cursor-wait transition-colors"
                >
                  {roundTransitionSaving ? 'Starting…' : `Begin ${nextLabel} →`}
                </button>
              </div>
            )}
          </div>
        ) : fjPhase ? (

          fjPhase === 'starting' ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-6 p-8 text-center">
              <p className="text-6xl">🍺</p>
              <div>
                <p className="text-xs text-yellow-400 uppercase tracking-widest mb-2">Final Tap</p>
                <p className="text-2xl font-black text-white mb-2">Players see the waiting screen</p>
                <p className="text-gray-500 text-sm">Open wagering when everyone is ready</p>
              </div>
              <div className="bg-gray-900 rounded-2xl p-4 border border-gray-800 w-full">
                <p className="text-xs text-gray-500 uppercase tracking-wider mb-3">Active Teams</p>
                <div className="space-y-2">
                  {[...teams].filter(t => fjActiveTeamIds.has(t.id)).map(t => (
                    <div key={t.id} className="flex items-center justify-between">
                      <span className="font-semibold text-sm">{t.name}</span>
                      <span className="font-mono text-yellow-400 text-sm">{scores.get(t.id) ?? 0}</span>
                    </div>
                  ))}
                </div>
              </div>
              <button
                onClick={openFJWagering}
                disabled={fjTransitionSaving || !fjQuestion}
                className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 disabled:opacity-50 transition-colors"
              >
                {fjTransitionSaving ? 'Opening…' : 'Open Wagering →'}
              </button>
              {!fjQuestion && (
                <div className="w-full rounded-xl border border-amber-500/40 bg-amber-950/40 p-3 space-y-2">
                  <p className="text-sm text-amber-200 font-semibold">
                    No Final Tap question found in this game's content — check that your
                    import file has a final_tap block.
                  </p>
                  <ConfirmAction
                    onConfirm={endFinalTapWithoutQuestion}
                    disabled={gameFinishSaving}
                    prompt="End the game now?"
                    confirmLabel="End game"
                    className="w-full py-3 rounded-xl font-black bg-amber-500 text-gray-950 hover:bg-amber-400 disabled:opacity-50 transition-colors"
                  >
                    {gameFinishSaving ? 'Finishing…' : 'End Game with Current Scores →'}
                  </ConfirmAction>
                  {gameFinishError && <p className="text-red-400 text-sm">{gameFinishError}</p>}
                </div>
              )}
              {fjTransitionError && <p className="text-red-400 text-sm">{fjTransitionError}</p>}
            </div>
          ) : fjPhase === 'wager' ? (
            <div className="flex-1 flex flex-col gap-4">
              <div className="bg-gray-900 rounded-2xl p-5 border border-gray-800">
                <p className="text-xs text-yellow-400 uppercase tracking-widest font-semibold mb-1">Final Tap</p>
                <p className="text-2xl font-black text-white mb-1">{fjCategoryName}</p>
                <p className="text-gray-500 text-sm">Collecting wagers — reveal the question when all teams are ready</p>
              </div>
              <div className="bg-gray-900 rounded-2xl p-5 border border-gray-800 flex-1">
                <p className="text-xs text-gray-500 uppercase tracking-wider mb-4">Wager Status</p>
                <div className="space-y-3">
                  {teams.filter(t => fjActiveTeamIds.has(t.id)).map(team => {
                    const wagered = fjWagerStatus.get(team.id) ?? false
                    return (
                      <div key={team.id} className="flex items-center gap-3">
                        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${wagered ? 'bg-green-400' : 'bg-gray-600 animate-pulse'}`} />
                        <span className="flex-1 font-semibold">{team.name}</span>
                        <span className="font-mono text-sm text-yellow-400">{scores.get(team.id) ?? 0}</span>
                        <span className={`text-xs font-semibold ${wagered ? 'text-green-400' : 'text-gray-600'}`}>
                          {wagered ? 'Ready' : 'Waiting…'}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
              <button
                onClick={revealFJQuestion}
                disabled={!fjQuestion || fjTransitionSaving}
                className="py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 disabled:opacity-30 transition-colors"
              >
                {fjTransitionSaving
                  ? 'Revealing…'
                  : fjWagerStatus.size >= fjActiveTeamIds.size && fjActiveTeamIds.size > 0
                    ? 'Reveal Question →' : 'Reveal Anyway →'}
              </button>
              {!fjQuestion && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-950/40 p-3 space-y-2">
                  <p className="text-sm text-amber-200 font-semibold">
                    No Final Tap question found in this game's content, so the reveal can't
                    run. Collected wagers will be discarded — nothing can judge them.
                  </p>
                  <ConfirmAction
                    onConfirm={endFinalTapWithoutQuestion}
                    disabled={gameFinishSaving}
                    prompt="End the game now?"
                    confirmLabel="End game"
                    className="w-full py-3 rounded-xl font-black bg-amber-500 text-gray-950 hover:bg-amber-400 disabled:opacity-50 transition-colors"
                  >
                    {gameFinishSaving ? 'Finishing…' : 'End Game with Current Scores →'}
                  </ConfirmAction>
                  {gameFinishError && <p className="text-red-400 text-sm">{gameFinishError}</p>}
                </div>
              )}
              {fjTransitionError && <p className="text-red-400 text-sm text-center">{fjTransitionError}</p>}
            </div>

          ) : fjPhase === 'question' ? (
            <div className="flex-1 flex flex-col gap-4">
              <div className="bg-gray-900 rounded-2xl p-5 border border-gray-800">
                <div className="flex items-center justify-between mb-3">
                  <p className="text-xs text-gray-500 uppercase tracking-widest">Final Tap — Answering</p>
                  <span className={`font-mono text-4xl font-black tabular-nums ${fjTimerSeconds <= 15 ? 'text-red-400' : 'text-yellow-400'}`}>
                    {fjTimerSeconds}
                  </span>
                </div>
                <div className="w-full h-2 bg-gray-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full w-full origin-left transition-[transform,background-color] duration-1000 ease-linear ${fjTimerSeconds <= 15 ? 'bg-red-500' : 'bg-yellow-400'}`}
                    style={{ transform: `scaleX(${Math.max(0, Math.min(1, ((fjTimerSeconds / 90) * 100) / 100))})` }}
                  />
                </div>
              </div>
              <div className="bg-gray-900 rounded-2xl p-4 border border-gray-800">
                <p className="text-xs text-gray-500 uppercase tracking-wider mb-3">Responses</p>
                <div className="space-y-2">
                  {teams.filter(t => fjActiveTeamIds.has(t.id)).map(team => {
                    const submitted = fjWagers.some(w => w.team_id === team.id && w.response !== null)
                    return (
                      <div key={team.id} className="flex items-center gap-3">
                        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${submitted ? 'bg-green-400' : 'bg-gray-600 animate-pulse'}`} />
                        <span className="flex-1 text-sm font-semibold">{team.name}</span>
                        {submitted && <span className="text-xs text-green-500">locked in</span>}
                      </div>
                    )
                  })}
                </div>
              </div>
              {fjQuestion && (
                <div className="bg-gray-900 rounded-2xl p-5 border border-gray-800 flex-1">
                  <p className="text-xs text-gray-500 uppercase tracking-wider mb-2">The Answer</p>
                  <p className="text-3xl font-bold leading-snug mb-4">{fjQuestion.answer}</p>
                  <div className="border-t border-gray-800 pt-3">
                    <p className="text-xs text-gray-600 uppercase tracking-wider mb-1">Expected Response</p>
                    <p className="text-green-400 text-2xl font-semibold leading-snug">{fjQuestion.correct_question}</p>
                  </div>
                </div>
              )}
              <button
                onClick={() => setFjTimerExpired(true)}
                className="py-3 rounded-xl text-sm font-bold text-gray-500 hover:text-red-400 border border-gray-800 hover:border-red-800 transition-colors"
              >
                End Timer Early
              </button>
              {fjTransitionError && <p className="text-red-400 text-sm text-center">{fjTransitionError}</p>}
            </div>

          ) : fjPhase === 'review' ? (() => {
            const reviewTeamId = fjRevealOrder[fjReviewIdx]
            const reviewWager  = fjWagers.find(w => w.team_id === reviewTeamId)
            if (!reviewTeamId) return (
              <div className="flex-1 flex flex-col items-center justify-center gap-4">
                <p className="text-gray-600">Loading review…</p>
                {fjTransitionError && <p className="text-red-400 text-sm text-center max-w-sm">{fjTransitionError}</p>}
                <button
                  onClick={() => { setFjTransitionError(''); setFjRevealOrder([]); setFjReviewIdx(0); setFjPhase(null) }}
                  className="px-4 py-2 rounded-xl text-sm font-bold bg-gray-800 text-yellow-400 hover:bg-gray-700 transition-colors"
                  title="Rebuild the review from the saved Final Tap state"
                >
                  Retry loading review
                </button>
              </div>
            )
            if (!reviewWager) return (
              <div className="flex-1 flex flex-col gap-4">
                <div className="bg-gray-900 rounded-xl px-4 py-3 border border-gray-800">
                  <p className="text-xs text-gray-500 uppercase tracking-widest">
                    Team {fjReviewIdx + 1} of {fjRevealOrder.length}
                  </p>
                </div>
                <div className="bg-gray-900 rounded-2xl p-5 border border-gray-800 flex-1 flex flex-col">
                  <p className="text-2xl font-black mb-1">{teamName(reviewTeamId)}</p>
                  <p className="text-gray-500 text-sm">
                    Never locked in a wager — nothing to judge. Their score stays as-is.
                  </p>
                </div>
                {(gameFinishSaving || gameFinishError) && (
                  <div
                    role={gameFinishError ? 'alert' : 'status'}
                    className={`rounded-xl border p-3 ${gameFinishError
                      ? 'border-red-500/50 bg-red-950/60'
                      : 'border-yellow-500/40 bg-yellow-950/40'}`}
                  >
                    <p className={`text-sm font-semibold ${gameFinishError ? 'text-red-200' : 'text-yellow-200'}`}>
                      {gameFinishError || 'Confirming final scores and finishing the game…'}
                    </p>
                    {gameFinishError && (
                      <button
                        onClick={finishGame}
                        disabled={gameFinishSaving}
                        className="mt-2 rounded-lg bg-red-200 px-3 py-1.5 text-sm font-black text-red-950 hover:bg-white disabled:opacity-50"
                      >
                        Retry Finish
                      </button>
                    )}
                  </div>
                )}
                <button
                  onClick={skipFJTeam}
                  disabled={gameFinishSaving || !!gameFinishError}
                  className="py-5 rounded-2xl font-black text-xl bg-gray-800 hover:bg-gray-700 active:bg-gray-900 disabled:cursor-wait disabled:opacity-50 transition-colors"
                >
                  {gameFinishSaving ? 'Finishing Game…' : 'Skip Team →'}
                </button>
              </div>
            )
            return (
              <div className="flex-1 flex flex-col gap-4">
                <div className="bg-gray-900 rounded-xl px-4 py-3 border border-gray-800 flex items-center justify-between">
                  <p className="text-xs text-gray-500 uppercase tracking-widest">
                    Team {fjReviewIdx + 1} of {fjRevealOrder.length}
                  </p>
                  <span className="text-xs text-gray-600 font-mono">wager: {reviewWager.amount}</span>
                </div>
                <div className="bg-gray-900 rounded-2xl p-5 border border-gray-800 flex-1 flex flex-col">
                  <p className="text-2xl font-black mb-1">{teamName(reviewTeamId)}</p>
                  <p className="text-xs text-yellow-400 font-mono mb-4">Wagered {reviewWager.amount} pts</p>
                  <div className="flex-1 bg-gray-800 rounded-xl p-4 min-h-16">
                    {reviewWager.response
                      ? <p className="text-white text-3xl font-semibold leading-snug break-words">{reviewWager.response}</p>
                      : <p className="text-gray-600 text-sm italic">No response submitted</p>}
                  </div>
                </div>
                {fjQuestion && (
                  <div className="bg-gray-950 rounded-xl px-4 py-2 border border-gray-800">
                    <p className="text-xs text-gray-600 uppercase tracking-wider">Expected</p>
                    <p className="text-green-400 text-2xl font-semibold leading-snug">{fjQuestion.correct_question}</p>
                  </div>
                )}
                {fjJudgmentError && (
                  <div role="alert" className="rounded-xl border border-red-500/50 bg-red-950/60 p-3">
                    <p className="text-sm font-semibold text-red-200">{fjJudgmentError}</p>
                    {fjJudgmentRetry && (
                      <button
                        onClick={() => submitFJJudgment(reviewWager, fjJudgmentRetry)}
                        disabled={fjJudgmentSaving}
                        className="mt-2 rounded-lg bg-red-200 px-3 py-1.5 text-sm font-black text-red-950 hover:bg-white disabled:opacity-50"
                      >
                        Try Again
                      </button>
                    )}
                  </div>
                )}
                {(gameFinishSaving || gameFinishError) && (
                  <div
                    role={gameFinishError ? 'alert' : 'status'}
                    className={`rounded-xl border p-3 ${gameFinishError
                      ? 'border-red-500/50 bg-red-950/60'
                      : 'border-yellow-500/40 bg-yellow-950/40'}`}
                  >
                    <p className={`text-sm font-semibold ${gameFinishError ? 'text-red-200' : 'text-yellow-200'}`}>
                      {gameFinishError || 'Confirming final scores and finishing the game…'}
                    </p>
                    {gameFinishError && (
                      <button
                        onClick={finishGame}
                        disabled={gameFinishSaving}
                        className="mt-2 rounded-lg bg-red-200 px-3 py-1.5 text-sm font-black text-red-950 hover:bg-white disabled:opacity-50"
                      >
                        Retry Finish
                      </button>
                    )}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    onClick={() => handleFJWrong(reviewWager)}
                    disabled={fjJudgmentSaving || gameFinishSaving || !!gameFinishError}
                    className="py-5 rounded-2xl font-black text-xl bg-red-700 hover:bg-red-600 active:bg-red-800 disabled:cursor-wait disabled:opacity-50 transition-colors"
                  >
                    {fjJudgmentSaving && fjJudgmentRetry === 'wrong'
                      ? 'Saving…'
                      : `✗ Wrong −${reviewWager.amount}`}
                  </button>
                  <button
                    onClick={() => handleFJCorrect(reviewWager)}
                    disabled={fjJudgmentSaving || gameFinishSaving || !!gameFinishError}
                    className="py-5 rounded-2xl font-black text-xl bg-green-600 hover:bg-green-500 active:bg-green-700 disabled:cursor-wait disabled:opacity-50 transition-colors"
                  >
                    {fjJudgmentSaving && fjJudgmentRetry === 'correct'
                      ? 'Saving…'
                      : `✓ Correct +${reviewWager.amount}`}
                  </button>
                </div>
              </div>
            )
          })() : (
            <div className="flex-1 flex flex-col items-center justify-center gap-6 p-8">
              <p className="text-xs text-gray-500 uppercase tracking-widest">Game Over</p>
              <p className="ti-stage-heading text-3xl text-yellow-400">{sortedTeams[0]?.name} wins!</p>
              <div className="w-full space-y-2">
                {sortedTeams.map((team, i) => (
                  <div key={team.id} className="flex items-center gap-3 bg-gray-900 rounded-xl px-4 py-3">
                    <span className="text-gray-600 w-6 text-center font-mono text-sm">{i + 1}</span>
                    <span className="flex-1 font-semibold">{team.name}</span>
                    <span className={`font-mono font-black text-sm ${(scores.get(team.id) ?? 0) < 0 ? 'text-red-400' : 'text-yellow-400'}`}>
                      {scores.get(team.id) ?? 0}
                    </span>
                  </div>
                ))}
              </div>
              <button
                onClick={showFinalScoreMap}
                className="w-full py-3 rounded-xl text-sm font-bold bg-gray-800 text-yellow-400 hover:bg-gray-700 transition-colors"
              >
                📈 Show Score Map on Projector
              </button>
              <MailingListExport />
              {newGameConfirm ? (
                <div className="flex flex-col gap-2 w-full">
                  <p className="text-sm text-center text-gray-400">Start a new game? This will clear everything.</p>
                  <div className="flex gap-2">
                    <button
                      onClick={() => { setNewGameConfirm(false); clearHostSession(); window.location.reload() }}
                      className="flex-1 py-3 rounded-xl text-sm font-bold bg-red-700 text-white hover:bg-red-600 transition-colors"
                    >Yes, New Game</button>
                    <button
                      onClick={() => setNewGameConfirm(false)}
                      className="flex-1 py-3 rounded-xl text-sm font-bold bg-gray-800 text-white hover:bg-gray-700 transition-colors"
                    >Cancel</button>
                  </div>
                </div>
              ) : (
                <button
                  onClick={() => setNewGameConfirm(true)}
                  className="w-full py-3 rounded-xl text-sm font-bold bg-gray-800 text-white hover:bg-gray-700 transition-colors"
                >
                  New Game
                </button>
              )}
            </div>
          )

        ) : !activeQuestion ? (
          hostDtPickQ ? (
            // ── Host-picked Double Tap: assign a team ─────
            <div className="flex-1 flex flex-col items-center justify-center gap-5 p-8 max-w-2xl mx-auto w-full">
              <div className="text-center">
                <p className="text-4xl mb-2">🍺</p>
                <p className="text-xs text-amber-400 uppercase tracking-widest font-black mb-1">Double Tap</p>
                <p className="font-black text-white text-2xl leading-tight">
                  {categories.find(c => c.id === hostDtPickQ.category_id)?.name}
                  {hostDtPickQ.point_value != null && (
                    <span className="text-yellow-400 font-mono text-lg font-bold ml-2">${hostDtPickQ.point_value}</span>
                  )}
                </p>
                <p className="text-gray-500 text-sm mt-2">
                  Pick the team taking this Double Tap — the wager screen opens on their phones
                </p>
              </div>
              <div className="w-full space-y-2">
                {sortedTeams.map(team => (
                  <button
                    key={team.id}
                    onClick={() => hostAssignDoubleTap(hostDtPickQ, team.id)}
                    className={`w-full px-4 py-3 rounded-xl text-sm font-bold transition-colors flex items-center justify-between ${
                      team.id === currentTurnTeamId
                        ? 'bg-amber-500 text-gray-950'
                        : 'bg-gray-800 hover:bg-gray-700 text-white'
                    }`}
                  >
                    <span>{team.name}{team.id === currentTurnTeamId ? ' · picking now' : ''}</span>
                    <span className="font-mono text-xs opacity-70">{scores.get(team.id) ?? 0}</span>
                  </button>
                ))}
              </div>
              <button
                onClick={() => setHostDtPickQ(null)}
                className="px-4 py-3 rounded-xl text-sm font-semibold text-gray-500 hover:text-red-400 hover:bg-gray-800 transition-colors"
              >
                Cancel
              </button>
            </div>
          ) : dtPendingTeamId && !previewInfo ? (
            // ── Double Tap waiting for wager + host override ──
            <div className="flex-1 flex flex-col items-center justify-center gap-5 p-8 max-w-2xl mx-auto w-full">
              <div className="text-center">
                <p className="text-4xl mb-2">🍺</p>
                <p className="text-xs text-amber-400 uppercase tracking-widest font-black mb-1">Double Tap</p>
                <p className="font-black text-white text-2xl leading-tight">
                  {teams.find(t => t.id === dtPendingTeamId)?.name ?? 'A team'} is wagering…
                </p>
                {(() => {
                  const qId = room.pending_question_id
                  const cat = qId ? categories.find(c => c.questions.some(q => q.id === qId)) : undefined
                  const q   = cat?.questions.find(q => q.id === qId)
                  return cat ? (
                    <p className="text-amber-300 font-bold text-lg mt-1">
                      {cat.name}{q?.point_value != null ? ` — $${q.point_value}` : ''}
                    </p>
                  ) : null
                })()}
                <p className="text-gray-500 text-sm mt-2">
                  Their phones have the wager screen. You can also set it from here — max{' '}
                  {doubleTapMaxWager(scores.get(dtPendingTeamId) ?? 0, room.status)} pts.
                </p>
              </div>
              <div className="w-full max-w-xs flex items-center gap-2">
                <input
                  type="number"
                  inputMode="numeric"
                  min={5}
                  placeholder="Wager"
                  value={hostWagerInput}
                  onChange={e => setHostWagerInput(e.target.value)}
                  className="flex-1 bg-gray-900 border border-gray-700 text-white text-center text-2xl font-mono font-black rounded-xl px-3 py-3 outline-none focus:ring-2 focus:ring-amber-400"
                />
                <button
                  onClick={hostSetDtWager}
                  disabled={hostWagerInput === ''}
                  className="px-5 py-4 rounded-xl font-black bg-amber-500 text-gray-950 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  Set →
                </button>
              </div>
              <button
                onClick={abortPreview}
                className="px-4 py-3 rounded-xl text-sm font-semibold text-gray-500 hover:text-red-400 hover:bg-gray-800 transition-colors"
              >
                Undo Pick
              </button>
            </div>
          ) : previewInfo ? (
            // ── Category preview ────────────────────────
            <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8 max-w-2xl mx-auto w-full">
              <div className="text-center">
                <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">Category Reveal</p>
                <p className="font-black text-white text-2xl leading-tight">{previewInfo.categoryName}</p>
                {previewInfo.pointValue != null && !previewInfo.doubleTapWager && (
                  <p className="text-yellow-400 font-mono text-lg font-bold">${previewInfo.pointValue}</p>
                )}
                {previewInfo.doubleTapWager !== undefined && (
                  <>
                    <div className="mt-2 inline-flex items-center gap-2 bg-amber-500/20 border border-amber-500/40 rounded-xl px-4 py-2">
                      <span>🍺</span>
                      <span className="text-amber-400 font-black text-xl">{previewInfo.doubleTapWager} pts wagered</span>
                    </div>
                    <div className="mt-2 flex items-center justify-center gap-2">
                      <input
                        type="number"
                        inputMode="numeric"
                        min={5}
                        placeholder="Change wager"
                        value={hostWagerInput}
                        onChange={e => setHostWagerInput(e.target.value)}
                        className="w-32 bg-gray-900 border border-gray-700 text-white text-center font-mono font-bold rounded-lg px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-amber-400"
                      />
                      <button
                        onClick={hostSetDtWager}
                        disabled={hostWagerInput === ''}
                        className="px-3 py-1.5 rounded-lg text-xs font-black bg-gray-800 text-amber-400 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                      >
                        Update
                      </button>
                    </div>
                  </>
                )}
              </div>
              {(() => {
                const q = categories.flatMap(c => c.questions).find(q => q.id === previewInfo.questionId)
                return q ? (
                  <div className="w-full space-y-3">
                    <div className="bg-gray-800 border border-gray-700 rounded-xl p-4">
                      <p className="text-xs text-gray-500 uppercase tracking-widest mb-2">Clue</p>
                      <p className="text-white text-3xl font-semibold leading-snug">{q.answer}</p>
                    </div>
                    <div className="bg-green-950 border border-green-800 rounded-xl p-4">
                      <p className="text-xs text-green-600 uppercase tracking-widest mb-2">Answer</p>
                      <p className="text-green-300 text-2xl font-bold leading-snug">{q.correct_question}</p>
                    </div>
                  </div>
                ) : null
              })()}
              <p className="text-gray-600 text-xs">Read the clue aloud, then open the buzzer: Space, Enter or a clicker works too</p>
              <div className="flex items-center gap-3">
                <button
                  ref={openBuzzerBtnRef}
                  onClick={() => openBuzzer(previewInfo.questionId)}
                  className="px-8 py-3 rounded-xl font-bold bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors"
                >
                  Open Buzzer
                </button>
                <button
                  onClick={abortPreview}
                  className="px-4 py-3 rounded-xl text-sm font-semibold text-gray-500 hover:text-red-400 hover:bg-gray-800 transition-colors"
                >
                  Undo Pick
                </button>
              </div>
            </div>
          ) : activeRoundComplete && activeRound !== null && activeRoundIsLast ? (
            // ── Last regular round done → Final Tap ───────
            <div className="flex-1 flex flex-col items-center justify-center gap-6 p-8">
              <div className="text-center">
                <p className="text-xs text-gray-500 uppercase tracking-widest mb-2">
                  {roundLabel(activeRound)} {manualRoundEnd ? 'Ended Early' : 'Complete'}
                </p>
                <p className="text-2xl font-black text-white">Ready for {FINAL_TAP_LABEL}?</p>
                <p className="text-gray-500 text-sm mt-2">Every team above 0 advances</p>
                {manualRoundEnd && (
                  <button
                    onClick={() => setManualRoundEnd(false)}
                    className="mt-2 text-xs text-gray-500 hover:text-yellow-400 transition-colors"
                  >
                    ← Back to the board
                  </button>
                )}
              </div>
              {(() => {
                const advancing = fjAdvancing(sortedTeams, t => scores.get(t.id) ?? 0)
                const advancingIds = new Set(advancing.map(t => t.id))
                const eliminated = sortedTeams.filter(t => !advancingIds.has(t.id))
                return (
                  <div className="w-full space-y-2">
                    <p className="text-xs text-gray-600 uppercase tracking-wider mb-1">Advancing</p>
                    {advancing.map(team => (
                      <div key={team.id} className="px-4 py-3 rounded-xl bg-yellow-400/10 border border-yellow-400/30 flex items-center justify-between">
                        <span className="font-bold text-white">{team.name}</span>
                        <span className="font-mono text-yellow-400 text-sm">{scores.get(team.id) ?? 0}</span>
                      </div>
                    ))}
                    {eliminated.length > 0 && (
                      <>
                        <p className="text-xs text-gray-600 uppercase tracking-wider mt-3 mb-1">Eliminated</p>
                        {eliminated.map(team => (
                          <div key={team.id} className="px-4 py-3 rounded-xl bg-gray-900 flex items-center justify-between opacity-50">
                            <span className="text-gray-400">{team.name}</span>
                            <span className="font-mono text-gray-600 text-sm">{scores.get(team.id) ?? 0}</span>
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                )
              })()}
              <button
                onClick={showRoundIntermission}
                className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors"
              >
                Show Scores &amp; Start {FINAL_TAP_LABEL} →
              </button>
            </div>
          ) : activeRoundComplete && activeRound !== null ? (
            // ── Round done → next regular round ───────────
            <div className="flex-1 flex flex-col items-center justify-center gap-6 p-8">
              <div className="text-center">
                <p className="text-xs text-gray-500 uppercase tracking-widest mb-2">
                  {roundLabel(activeRound)} {manualRoundEnd ? 'Ended Early' : 'Complete'}
                </p>
                <p className="text-2xl font-black text-white">Ready for {nextLabel}?</p>
                <p className="text-gray-500 text-sm mt-2">Assign first pick, then start when you're ready</p>
                {manualRoundEnd && (
                  <button
                    onClick={() => setManualRoundEnd(false)}
                    className="mt-2 text-xs text-gray-500 hover:text-yellow-400 transition-colors"
                  >
                    ← Back to the board
                  </button>
                )}
              </div>

              <div className="w-full space-y-2">
                <p className="text-xs text-gray-600 uppercase tracking-wider mb-1">First pick</p>
                {sortedTeams.map(team => (
                  <button
                    key={team.id}
                    onClick={() => assignTurn(
                      team.id === currentTurnTeamId ? null : team.id
                    )}
                    className={`w-full px-4 py-3 rounded-xl text-sm font-bold transition-colors flex items-center justify-between ${
                      team.id === currentTurnTeamId
                        ? 'bg-yellow-400 text-gray-950'
                        : 'bg-gray-800 hover:bg-gray-700 text-white'
                    }`}
                  >
                    <span>{team.name}</span>
                    <span className="font-mono text-xs opacity-70">
                      {scores.get(team.id) ?? 0}
                    </span>
                  </button>
                ))}
              </div>

              <button
                onClick={showRoundIntermission}
                className="w-full py-4 rounded-2xl text-xl font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors"
              >
                Show Scores &amp; Start {nextLabel} →
              </button>
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center gap-2">
              <p className="text-gray-700 text-sm">No active question</p>
              <p className="text-gray-800 text-xs">Select one from the list on the left</p>
              {activeRound !== null && catRevealRound == null && (
                // Manual early advance (RND-02): host's call when the clock says so.
                // Only shows the transition panel — nothing changes until the host
                // confirms with "Show Scores & Start …".
                <div className="mt-6">
                  <ConfirmAction
                    onConfirm={endRoundEarly}
                    prompt={`End ${roundLabel(activeRound)} with clues left?`}
                    confirmLabel="End round"
                    className="text-xs text-gray-600 hover:text-yellow-400 transition-colors"
                    title={`Skip the remaining ${roundLabel(activeRound)} clues and move on to ${nextLabel}`}
                  >
                    End {roundLabel(activeRound)} early → {nextLabel}
                  </ConfirmAction>
                </div>
              )}
            </div>
          )
        ) : (
          <>
            {/* Question card */}
            <div className="bg-gray-900 rounded-2xl p-5 border border-gray-800">
              <div className="flex items-start justify-between mb-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs bg-yellow-400 text-gray-950 font-bold px-2 py-0.5 rounded-full">
                    Active
                  </span>
                  <span className="text-xs text-gray-300 font-bold uppercase tracking-wide">
                    {categories.find(c => c.id === activeQuestion.category_id)?.name}
                  </span>
                  {doubleTapWager !== null ? (
                    <span className="text-xs bg-amber-500 text-gray-950 font-black px-2 py-0.5 rounded-full">
                      🍺 DOUBLE TAP! {doubleTapWager} pts
                    </span>
                  ) : activeQuestion.point_value ? (
                    <span className="text-xs text-yellow-400 font-mono font-semibold">
                      {activeQuestion.point_value} pts
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={skipQuestion}
                    className="text-xs px-2 py-1 rounded bg-gray-800 text-gray-400 hover:text-yellow-300 hover:bg-gray-700 transition-colors"
                    title="Mark as answered (no winner) and return to board"
                  >
                    Skip
                  </button>
                  <button
                    onClick={deactivateQuestion}
                    className="text-xs px-2 py-1 rounded bg-gray-800 text-gray-400 hover:text-red-400 hover:bg-gray-700 transition-colors"
                    title="Return to board (question stays available)"
                  >
                    Return to Board
                  </button>
                </div>
              </div>
              <p className="text-3xl font-bold mt-3 mb-3 leading-snug">{activeQuestion.answer}</p>
              {buzzWindowRemaining !== null && doubleTapWager === null && (
                <div className="mb-4">
                  <div className="flex justify-between items-center mb-1">
                    <p className="text-xs text-gray-500 uppercase tracking-wider">Buzz window</p>
                    <span className={`font-mono font-black text-sm tabular-nums ${buzzWindowRemaining <= 10 ? 'text-red-400' : 'text-gray-300'}`}>
                      {buzzWindowRemaining}s
                    </span>
                  </div>
                  <div className="w-full h-1.5 bg-gray-800 rounded-full overflow-hidden">
                    <div
                      className={`h-full w-full origin-left transition-[transform,background-color] duration-1000 ease-linear ${buzzWindowRemaining <= 10 ? 'bg-red-500' : 'bg-yellow-400'}`}
                      style={{ transform: `scaleX(${Math.max(0, Math.min(1, ((buzzWindowRemaining / 25) * 100) / 100))})` }}
                    />
                  </div>
                </div>
              )}
              {debugTimingMode && (
                <div className="mb-4 bg-black/40 rounded-lg p-3 border border-green-900">
                  <p className="text-xs text-green-500 uppercase tracking-wider mb-2 font-semibold">
                    🔬 Reveal timing ({debugReports.length} reported)
                  </p>
                  {debugReports.length === 0 ? (
                    <p className="text-xs text-gray-600">Waiting for player reports…</p>
                  ) : (() => {
                    const times = debugReports.map(r => r.revealT)
                    const spread = Math.max(...times) - Math.min(...times)
                    const min = Math.min(...times)
                    return (
                      <>
                        <p className="text-xs mb-2">
                          <span className="text-gray-500">spread across {debugReports.length}: </span>
                          <span className={`font-mono font-bold ${spread > 100 ? 'text-red-400' : 'text-green-400'}`}>{spread}ms</span>
                        </p>
                        <div className="font-mono text-[10px] leading-relaxed max-h-32 overflow-y-auto">
                          {[...debugReports].sort((a, b) => a.revealT - b.revealT).map((r, i) => (
                            <div key={i} className={`flex gap-2 ${r.path === 'FALLBACK-DB' ? 'text-orange-400' : 'text-gray-400'}`}>
                              <span className="w-16 truncate">{r.team}</span>
                              <span className="w-10">{r.device}</span>
                              <span className="w-14">+{r.revealT - min}ms</span>
                              <span className="w-16">clk {r.clkOffset}ms</span>
                              <span className="w-16">recv {r.recvDelay ?? '—'}ms</span>
                              <span>{r.path}</span>
                            </div>
                          ))}
                        </div>
                      </>
                    )
                  })()}
                </div>
              )}
              <div className="border-t border-gray-800 pt-3">
                <p className="text-xs text-gray-600 uppercase tracking-wider mb-1">Expected response</p>
                <p className="text-green-400 text-2xl font-semibold leading-snug">{activeQuestion.correct_question}</p>
              </div>
            </div>

            {judgingBuzz ? (
              // ── Judging panel ───────────────────────────
              <div className="bg-gray-900 rounded-2xl p-5 flex-1 flex flex-col border border-gray-800">
                <div className="flex items-center justify-between mb-4">
                  <p className="text-xs text-gray-500 uppercase tracking-wider font-semibold">
                    Judging{cheersIds.has(judgingBuzz.id) && <span className="ml-2 text-amber-300">🥂 Cheers!</span>}
                  </p>
                  <BuzzTimer buzz={judgingBuzz} now={nowMs} large />
                </div>
                {judgingLocked && (
                  <p className="mb-3 text-sm font-semibold text-amber-300">Waiting for every Cheers! team to answer or run out of time…</p>
                )}

                <p className="text-2xl font-black mb-4">{teamName(judgingBuzz.team_id)}</p>

                <div className="flex-1 bg-gray-800 rounded-xl p-4 mb-5 min-h-20">
                  {judgingBuzz.response ? (
                    <p className="text-white text-3xl font-semibold leading-snug break-words">{judgingBuzz.response}</p>
                  ) : judgingBuzz.response_submitted_at ? (
                    <p className="text-gray-500 text-sm italic">⏱ No response — time expired</p>
                  ) : (
                    <p className="text-gray-600 text-sm italic">Waiting for response…</p>
                  )}
                </div>

                {judgmentError && (
                  <div role="alert" className="mb-4 rounded-xl border border-red-500/50 bg-red-950/60 p-3">
                    <p className="text-sm font-semibold text-red-200">{judgmentError}</p>
                    {judgmentRetry && (
                      <button
                        onClick={() => submitJudgment(judgingBuzz, judgmentRetry)}
                        disabled={judgmentSaving}
                        className="mt-2 rounded-lg bg-red-200 px-3 py-1.5 text-sm font-black text-red-950 hover:bg-white disabled:opacity-50"
                      >
                        Try Again
                      </button>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <button
                    onClick={() => handleWrong(judgingBuzz)}
                    disabled={judgmentSaving || judgingLocked}
                    className="py-5 rounded-2xl font-black text-xl bg-red-700 hover:bg-red-600 active:bg-red-800 disabled:cursor-wait disabled:opacity-50 transition-colors"
                  >
                    {judgmentSaving && judgmentRetry === 'wrong'
                      ? 'Saving…'
                      : `✗ Wrong −${doubleTapWager ?? activeQuestion?.point_value ?? 0}`}
                  </button>
                  <button
                    onClick={() => handleCorrect(judgingBuzz)}
                    disabled={judgmentSaving || judgingLocked}
                    className="py-5 rounded-2xl font-black text-xl bg-green-600 hover:bg-green-500 active:bg-green-700 disabled:cursor-wait disabled:opacity-50 transition-colors"
                  >
                    {judgmentSaving && judgmentRetry === 'correct'
                      ? 'Saving…'
                      : `✓ Correct +${doubleTapWager ?? activeQuestion?.point_value ?? 0}`}
                  </button>
                </div>

                <button
                  onClick={clearJudging}
                  disabled={judgmentSaving}
                  className="mt-3 text-xs text-gray-700 hover:text-gray-500 disabled:cursor-wait disabled:opacity-40 transition-colors"
                >
                  Cancel judging
                </button>
              </div>
            ) : (
              // ── Buzz queue ──────────────────────────────
              <div className="bg-gray-900 rounded-2xl p-5 flex-1 border border-gray-800 flex flex-col">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="ti-label">Buzz queue</h3>
                  <div className="flex items-center gap-2">
                    {buzzes.length > 0 && (
                      <button
                        onClick={clearBuzzQueue}
                        className="text-xs text-gray-600 hover:text-red-400 transition-colors"
                        title="Delete all buzzes and reopen question for new buzzes"
                      >
                        Clear
                      </button>
                    )}
                    <span className="text-xs text-gray-600 bg-gray-800 px-2 py-0.5 rounded-full">
                      {pendingBuzzes.length} pending
                    </span>
                  </div>
                </div>

                {buzzes.length === 0 ? (
                  <div className="text-center py-8">
                    <p className="text-gray-700 text-sm">{pendingDeactivation ? 'No other buzzes.' : 'Waiting for buzzes…'}</p>
                    {doubleTapWager !== null && (
                      <p className="text-amber-400 font-black text-2xl mt-3">🍺 {doubleTapWager} pts wagered</p>
                    )}
                  </div>
                ) : (
                  <ul className="space-y-2">
                    {cheersGroup.length > 0 && (
                      <li className="px-1 pb-1">
                        <p className="text-amber-300 font-black text-lg">🥂 CHEERS! {cheersGroup.length} teams tied</p>
                        <p className="text-xs text-gray-500">
                          {cheersUnlocked
                            ? 'Judge in any order. Earliest correct answer picks next.'
                            : 'Judging unlocks when every tied team has answered or run out of time.'}
                        </p>
                      </li>
                    )}
                    {queueOrder.map(buzz => {
                      const i = buzzes.indexOf(buzz)
                      const inCheers = cheersIds.has(buzz.id)
                      const isNextUp = buzz.id === nextUpId
                      const canJudge = isNextUp || (inCheers && buzz.status === 'pending')
                      return (
                        <li
                          key={buzz.id}
                          className={`flex items-center gap-3 px-4 py-3 rounded-xl ${
                            buzz.status === 'correct'
                              ? 'bg-green-900/30 border border-green-800/60'
                              : buzz.status === 'wrong' || buzz.status === 'expired'
                                ? 'opacity-40 bg-gray-800/50'
                                : isNextUp
                                  ? 'bg-yellow-400/10 border border-yellow-400/50'
                                  : inCheers
                                    ? 'bg-amber-400/10 border border-amber-400/40'
                                    : 'bg-gray-800'
                          }`}
                        >
                          <span className="text-xs text-gray-600 w-5 shrink-0 text-center font-mono">{i + 1}</span>
                          <div className="flex-1 min-w-0">
                            <p className={`font-semibold ${isNextUp ? 'text-yellow-400' : 'text-white'}`}>
                              {teamName(buzz.team_id)}
                            </p>
                            {buzz.response && (
                              <p className="text-xl text-gray-200 italic leading-snug break-words">{buzz.response}</p>
                            )}
                            {buzz.status === 'pending' && !buzz.response && (
                              <p className="text-xs text-gray-600">typing…</p>
                            )}
                          </div>
                          <span className={`text-xs font-medium shrink-0 ${
                            buzz.status === 'correct' ? 'text-green-400'
                            : buzz.status === 'wrong'   ? 'text-red-400'
                            : buzz.status === 'expired' ? 'text-gray-600'
                            : 'text-gray-500'
                          }`}>
                            {buzz.status !== 'pending' && buzz.status}
                          </span>
                          <BuzzTimer buzz={buzz} now={nowMs} />
                          {canJudge && (
                            <button
                              onClick={() => handleJudge(buzz)}
                              disabled={inCheers && !cheersUnlocked}
                              className="ml-1 px-4 py-1.5 rounded-lg text-xs font-black bg-yellow-400 text-gray-950 hover:bg-yellow-300 transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              Judge
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}

                {pendingDeactivation && (
                  <button
                    onClick={deactivateQuestion}
                    className="mt-4 w-full py-4 rounded-2xl font-black text-lg bg-blue-600 hover:bg-blue-500 active:bg-blue-700 transition-colors"
                  >
                    Open Board
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
