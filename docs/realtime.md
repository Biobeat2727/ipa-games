# Real-Time Architecture

## Channel Naming

**Single broadcast channel per room:** `room:{room.id}` (UUID)

The room's UUID is used — never the `code` column. Every client that has resolved to the same room subscribes to the same channel name. This is deterministic: every client fetches the room ID from the DB, so there is no possibility of mismatch.

Additional scoped channels:
- `host-lobby-{roomId}` — postgres_changes on `teams` (host lobby only)
- `play-room-{roomId}` — postgres_changes on `rooms` (player, watching for status changes)
- `play-teams-{roomId}` — postgres_changes on `teams` (player select_team screen)
- `play-buzz-{buzzId}` — postgres_changes on `buzzes` (player watching their own buzz result)
- `play-team-{teamId}` — postgres_changes on `players` (lobby teammate list)
- (pre-game phases listen for `lobby_closed` / `team_kicked` on `room:{roomId}` itself, with listener-scoped unsubscribes — the old `play-kick-{roomId}` channel never received anything, since the host publishes on `room:{roomId}`)
- `host-game-{roomId}` — postgres_changes on `rooms` + `teams`
- `host-questions-{roomId}` — postgres_changes on `questions` filtered by `category_id=in.(...)`
- `host-buzzes-{questionId}` — postgres_changes on `buzzes` for active question
- `host-fj-wagers-{roomId}` — postgres_changes on `wagers`
- `projector-db-{roomId}` — postgres_changes on `rooms`, `teams`, `questions`
- `projector-buzzes-{questionId}` — postgres_changes on `buzzes` for active question

---

## Broadcast Events (all on `room:{roomId}`)

### Lobby / Lifecycle


| Event | Sender | Payload | Effect |
|---|---|---|---|
| `team_joined` | Player | `{}` | Host + other players on select_team refresh team list |
| `player_left` | Player | `{ team_id }` | Host immediately refreshes lobby player counts |
| `lobby_closed` | Host | `{}` | All clients kicked: players → `no_lobby`, projector → `waiting` |
| `team_kicked` | Host | `{ team_id, team_name }` | Sent after the `kick_team` database function commits (lobby ✕ or in-game scoreboard ✕). Phones on that team clear their session and land on the Team-or-Solo screen with a "host removed your team" notice (room retained so they can rejoin); other players drop the team from their scoreboard; projector re-reads the roster. If the kicked team held the pick, the host follows with a `turn_change` to the top remaining team |
| `game_state_change` | Host | `{ status, fj_category?, active_team_ids? }` | All clients transition to new game state. `status` is `round_1` / `round_2` / `round_3` (checked with `isRegularRoundStatus` from `src/lib/rounds.ts` — clients load that round's board, wipe question / Double Tap / category-reveal / intermission state, and show the `ROUND N` splash for rounds after the first) or `final_jeopardy` |
| `round_intermission` | Host | `{ snapshots: ScoreSnapshot[] }` | Score-history map between rounds (after Round 1, 2 and 3) and as the end-of-game recap; clients persist it in `sessionStorage` keyed by room + status so a refresh restores it |
| `intermission_closed` | Host | `{}` | Dismisses the score map |
| `category_reveal` | Host | `{ round, revealed_ids: string[], done?: boolean, guideStep?: number }` | Before the first Round 1 reveal, guideStep selects the same public slide on joined phones and the projector (zero-based, -1 or absent hides it). The host repeats the selection on sync and every five seconds. Round-start category intros: players + projector hide headers not in `revealed_ids`, pop-animate the last id, and gate tile taps until `done`. Idempotent (full set every event); host re-broadcasts every 5s while the intro panel is open; clients also self-clear on `question_preview`/`question_activated`, round changes, and `lobby_closed` |

### Question Flow

| Event | Sender | Payload | Effect |
|---|---|---|---|
| `question_preview` | Player (turn) | `{ questionId, categoryName, pointValue, startTs }` | 10s countdown shown on all screens |
| `question_selection_cleared` | Host | `{}` | Clears a pending preview after host undo or turn reassignment |
| `question_activated` | Host | `{ question_id }` | Buzz button goes live; `rooms.current_question_id` set |
| `question_deactivated` | Host | `{}` | Clears active question on all clients |
| `timer_start` | Host | `{ start_timestamp, duration_seconds, team_id, buzz_id, team_name }` | Synced countdown on all screens |
| `score_update` | Host | `{ teams: [{id, score}], current_question_id?, answered_question_id? }` | Updates scores everywhere; greys out answered board cell |
| `turn_change` | Host | `{ team_id: string \| null }` | Assigns or clears category-pick rights |

### Final Jeopardy

| Event | Sender | Payload | Effect |
|---|---|---|---|
| `fj_wager_open` | Host | `{ active_team_ids: string[] }` | Active players enter wager phase; eliminated players enter done |
| `fj_wager_locked` | Player | `{ team_id }` | Projector + host update wager status display |
| `fj_question_revealed` | Host | `{ question_id, start_ts, response_deadline_at, duration }` | Question shown; all screens count down to the persisted database deadline |
| `fj_timer_expired` | Host | `{}` | Players make an idempotent fallback call to `submit_final_response`, then enter review |
| `fj_answer_reveal` | Host | `{ team_id, team_name, response }` | Projector shows team's response during review |
| `fj_answer_judged` | Host | `{ team_id, status, wager, new_score }` | Projector shows result + score change |
| `game_over` | Host | `{ scores: [{id, name, score}] }` | Phones show their own results view using rooms.score_snapshots and the final scores. Further intermission commands only switch the projector and host. |

---

## Timer Logic

Display timers carry a shared timestamp and compare it with `serverNow()`, which is corrected
against Ably server time:

```
remaining = Math.max(0, start_timestamp + duration_ms - serverNow())
```

Regular and Double Tap answer windows persist `buzzes.response_deadline_at`; Final Tap persists
`rooms.final_response_deadline_at`. Reconnecting screens derive their display timers from those
immutable deadlines. Regular/Double Tap deadlines are enforced by a database trigger; Final Tap is
enforced by `submit_final_response`, which also makes the first teammate response authoritative.

---

## Reliability Pattern

**postgres_changes requires the table to be added to the Supabase realtime publication** (Dashboard → Database → Replication). Currently required for: `rooms`, `teams`, `players`, `questions`, `buzzes`, `wagers`.

**Broadcasts are the primary real-time path** for game events. postgres_changes is a secondary/fallback for data integrity.

**Round transitions are DB-first.** The host writes `rooms.status` (with a
`WHERE status = <current>` precondition) and only then broadcasts `game_state_change`.
Clients that miss the broadcast still converge through the `rooms` postgres_changes
subscription / 3-second poll, because every client derives the board from
`statusToRound(room.status)` — `round_3` is handled the same way as `round_1`/`round_2`
in the player's room subscription, the projector's `resyncAll`, initial discovery, and
reconnect recovery.

**Lobby count reliability:** The host refreshes counts after every `players` database change and
after `team_joined` / `player_left` broadcasts. A three-second poll heals missed events. Refreshes
carry an increasing sequence so an older, slower request cannot overwrite newer counts.

**Key pattern for stable callbacks:** The projector uses `roomRef` (a ref synced to `room` state) inside `resyncAll` and `refetchTeams` so these `useCallback` functions never go stale inside effect closures. Both channels call `resyncAll()` in their `SUBSCRIBED` callbacks to catch any events missed during connection.

**`team_joined` broadcast reliability:** The player sends this on the `room:${roomId}` channel that is already subscribed (stored in `lobbyChannelRef`). A new channel with the same name must NOT be created — Supabase's client caches channel objects by name, so creating a duplicate returns the same object, and cleanup from a phase transition would silently kill it.

## Fairness update (Random light, host timers, Cheers!)

- **Random light.** `activateQuestion` (host) picks the reveal delay once per clue,
  uniformly between `REVEAL_DELAY_MIN_MS` (550) and `REVEAL_DELAY_MAX_MS` (1500), and
  sends it as the single `buzz_opened_at` instant, as before. Phones still flip at that
  shared server-clock instant; nothing random happens on phones. The database copies
  each clue's instant to `questions.buzz_opened_at` (trigger on `rooms`).
- **Host timers.** Every pending buzz in the host queue counts down from its own
  `response_deadline_at` against `serverNow()`; red under 5 s, "Answered ✓" once
  `response` is set, "Out of time" at zero. The old `judgeStartTime` timer is gone.
- **`cheers`** (host → all): `{ question_id, teams: [{ id, name }], deadline }`. Sent
  when the host's buzz rows show a Cheers! group (`buzzes.cheers`, set only by the
  database) and again if the group or deadline changes. Tied phones move their answer
  timer to the shared `deadline`. Refreshed tied phones rebuild it from `buzzes`.
- Cheers! judgments reuse `score_update`: `winning_team_id` / `wrong_buzz_id` per
  member, with `current_question_id: null` only once the whole group is judged.
