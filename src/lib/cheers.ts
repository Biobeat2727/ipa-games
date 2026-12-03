// Cheers! (docs/fairness-update-spec.md §3). The database decides the group
// (buzzes.cheers, set by supabase/fairness_random_light_cheers.sql); these
// mirrors are only for display timing. Change both places together.
import type { Buzz } from './types'

export const CHEERS_WINDOW_MS = 100
export const CHEERS_SETTLE_MS = 250

/** Members of this clue's Cheers! group in tap order, or [] when there is none.
 *  Filters by question: right after a new clue opens, the buzz list can still
 *  hold the previous clue's rows until the next fetch lands. */
export function cheersMembers(buzzes: Buzz[], questionId: string | null | undefined): Buzz[] {
  if (!questionId) return []
  const members = buzzes.filter(b => b.cheers && b.question_id === questionId)
  if (members.length < 2) return []
  // The buzzes arrive ordered by buzzed_at from the database; a stable sort on
  // parsed time keeps that order for sub-millisecond ties.
  return [...members].sort((a, b) => new Date(a.buzzed_at).getTime() - new Date(b.buzzed_at).getTime())
}

/** True once the host may judge the group: settled, and every member has
 *  submitted or the shared deadline has passed. Mirrors judge_buzz. */
export function cheersJudgingUnlocked(members: Buzz[], now: number): boolean {
  if (members.length === 0) return true
  // Small margin so the host button never unlocks before the database agrees
  // (serverNow() is within tens of ms of the database clock).
  const MARGIN_MS = 300
  const first = new Date(members[0].buzzed_at).getTime()
  if (now < first + CHEERS_SETTLE_MS + MARGIN_MS) return false
  return members.every(b =>
    b.response_submitted_at !== null || now > new Date(b.response_deadline_at).getTime() + MARGIN_MS
  )
}

/** Broadcast payload for the `cheers` event (host → phones). */
export type CheersPayload = {
  question_id: string
  teams: Array<{ id: string; name: string }>
  deadline: number // shared response_deadline_at, server-clock ms
}
