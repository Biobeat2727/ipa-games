# Fairness Update Spec: Random Light, Cheers!, Host Timers, On Fire

Written 2026-12-01 with Davey. Hand this to Claude Code; Davey will adjust as it gets built.

## Why

Two months in, a few regular tables win most buzzer races and the rest of the room
complains that their button "doesn't work" or "glitches." The buzz data backs both up:

- On the last four clean Thursday nights (10/22, 10/29, 11/12, 11/19), the median gap
  between 1st and 2nd tap was about 0.1 to 0.17 s. Nearly half of all races were decided
  by under 0.1 s, about 4 in 5 by under 0.25 s.
- On 11/19, eleven teams buzzed but four won almost 90% of the first taps.
- Top tables are rarely wrong when first (for example 15/15 and 23/23), so the queue
  almost never reaches anyone else.

Causes found in the code:

1. **Fixed reveal delay.** `REVEAL_BUFFER_MS = 550` in `src/routes/host/Game.tsx`. The
   button always lights exactly 0.55 s after the host clicks Open Buzzer, so regulars
   tap on a learned rhythm instead of reacting to the light.
2. **Near-ties are noise.** `claim_buzz` (`supabase/serialize_buzz_queue.sql`) stamps
   `buzzed_at` under a per-clue advisory lock, so in a pile-up the order partly reflects
   which transaction got the lock first.

## Guiding rule

**Open up who gets to play. Do not change how the game scores.** A wrong answer still
subtracts the clue value. A right answer still adds it. Points never come from anything
new in this spec.

## Build order

Phase 1, in this order: (1) Random light + (1b) timing measurement, (4) Host timers,
(3) Cheers!, (5) On fire. Items 1, 1b and 4 are small and can ship first on their own.

**Do not change the pre-light lockout.** The existing rule (3 taps within 1.5 s before
the light locks the team out for that clue, `handlePreBuzzTap` in
`src/routes/play/index.tsx`) is intentional: phones get bumped by accident, so one or two
stray taps must never cost anyone. Leave it exactly as it is.
Phase 2, the Wheel, is **not** to be built now (notes at the bottom).

Follow CLAUDE.md: database changes first, applied between games, then the frontend.
Run `npx tsc -b` before deploying. Update `docs/game-flow.md`, `docs/realtime.md` and
`docs/views.md` to match when done.

---

## 1. Random light

- In `activateQuestion` (host `Game.tsx`), pick the reveal delay once per clue at random
  between **550 ms and 1500 ms**, instead of the fixed 550.
- The 550 ms minimum must stay: it is the time the broadcast needs to reach every phone
  before the shared instant.
- Picked once on the host and sent as the single `buzz_opened_at` instant, exactly like
  today. Nothing random happens on phones. All phones still light at the same server-clock
  instant.
- 550 ms is a delivery buffer, not a guarantee. A phone that gets the broadcast late
  lights late, same as today.
- **Do not change how `claim_buzz` accepts or timestamps buzzes.** Its existing 150 ms
  allowance (for small clock differences between phones and the server) and its
  `buzzed_at` stamping stay exactly as they are. Taps on the unlit button never reach
  the server; that stays as is too.
- Double Tap is unchanged (no buzz window).
- Make the min/max two named constants so Davey can tune them.
- **Also save each clue's reveal instant on the clue itself** (for example a
  `questions.buzz_opened_at` column written in the same update). Today
  `rooms.buzz_opened_at` is overwritten every clue, so reaction time from the light
  can't be measured afterward. Ship this with the random light so the first night is
  already measurable.

## 1b. Timing measurement (log only, does NOT change who wins)

Open question: should buzz races eventually be ranked by each phone's own measured
reaction time (light-to-tap on that phone) instead of server arrival order? That would
remove network-speed and clock-sync differences (most players are on their own cell data, not the bar Wi-Fi), but it changes who wins in some cases (a phone
that lights late is measured from its own late light), and the number is reported by
the phone. Decide with data from Davey's room, not theory. So for now: **measure in the
background, keep ranking by server order.**

Record with each buzz (new nullable columns on `buzzes`, written by `claim_buzz` from
values the phone sends; ignore them for ordering):

- `client_light_offset_ms`: when this phone actually flipped to the lit button, in
  `serverNow()` terms, minus the scheduled `buzz_opened_at`. Shows how far apart phones
  really light up. Take the timestamp in a `requestAnimationFrame` callback right after
  the reveal renders, as the closest browser estimate of when it hit the screen.
- `client_reaction_ms`: `performance.now()` at the buzz `pointerdown` minus the reveal
  timestamp above. Treat it as an estimate: it doesn't capture exact display or touch
  hardware timing.
- `client_clock_offset_ms` and `client_sync_rtt_ms`: the phone's current clock offset
  (`getClockOffsetMs()`) and the round-trip of the sample it trusted (expose the best RTT
  from `syncServerClock()` in `src/lib/ably.ts`). A big RTT means a less trustworthy
  offset.

**Every phone reports its light, not just phones that buzz.** Otherwise the analysis only
covers devices that tapped and misses the phones having the most trouble (slow connections,
bad clock sync), which are exactly the ones that never win. On every regular clue,
each phone sends one fire-and-forget report right after its reveal renders, saved to a
new table (for example `reveal_reports`: question_id, team_id, device id,
`client_light_offset_ms`, `client_clock_offset_ms`, `client_sync_rtt_ms`, which path
revealed it: scheduled broadcast or DB fallback). It must never block or delay the
button. One row per phone per clue is a light write load.

The existing DEV-only 🔬 Timing tool (`buzz_debug_report`) already reports some of this
over the broadcast but doesn't save it; this makes it permanent and always on.

After one or two nights, compare:

- How often ranking by `client_reaction_ms` would have picked a different first team
  than server order, and by how many ms.
- The spread of `client_light_offset_ms` across phones (are phones really within 50 ms
  of each other?).
- Whether any phone or team is consistently early or late.

Cheap physical check Davey can do: film several phones side by side in slow motion while
opening the buzzer and see how far apart the lights actually appear. Compare that with
the same clue's `reveal_reports` rows to see how closely the phones' own estimates match
what players actually see.

Which measure decides races (server order or phone reaction time) is Davey's call once
the data is in. Phone timing judges each table from the moment its own light appeared,
which is the analog-buzzer ideal; server order is what the room runs on today.

Only after that, decide whether to switch ranking, improve clock sync (more samples,
periodic re-sync), or leave it. If the data shows phones lighting up far enough apart
to matter (more than the 100 ms Cheers! window), revisit how buzzes that arrive just
before the official light are recorded. Until then, no change.

## 3. Cheers! (tie rule)

The name is **Cheers!** (glasses clinking at the same moment).

### What counts as a Cheers!

- A buzz qualifies if its `buzzed_at` is **≤ first buzz's `buzzed_at` + 100 ms**.
  `CHEERS_WINDOW_MS = 100`, one named constant, easy to change. `buzzed_at` is stamped
  under the per-clue lock in `claim_buzz`, so it measures when the database recorded the
  buzz, not the physical tap. Cheers! softens that uncertainty; it doesn't remove it.
- One team in the window: **exactly today's flow**, nothing changes.
- Two or more teams: a Cheers!.
- Never on Double Tap. Final Tap is unaffected.

### Server side

- The tie group must be decided by the database, not by any client, and must be
  idempotent and refresh-safe like the rest of the buzz flow.
- The group closes **250 ms after the first buzz's `buzzed_at`** (`CHEERS_SETTLE_MS`).
  The settle time only gives in-flight requests a chance to be recorded; it does not
  widen the window. A buzz recorded during the settle time but stamped later than
  first + 100 ms is **not** in the group and goes to the normal queue.
- Every team in the group gets the **same** immutable `response_deadline_at`
  (group close + 15 s). Existing deadline trigger and `submit_buzz_response` rules apply:
  late or duplicate submissions rejected. `response_submitted_at` is already stamped
  server-side with `clock_timestamp()`; it is used for the pick rule below.
- `judge_buzz` (`supabase/atomic_buzz_judgment.sql`) must allow judging each group member.
  Scoring per judgment is unchanged: correct adds the value, wrong subtracts it.
- **Judging waits for the whole group.** In a Cheers!, the host cannot judge and the
  projector does not show any tied team's answer until every tied team has submitted
  or the shared deadline has passed. They all answered in the same window, so nobody
  should get to hear another tied team's answer first. This applies **only** to Cheers!.
  Regular clues stay exactly as today: Davey reads and judges answers as they come in,
  and teams who buzz later can hear earlier answers. That's part of the game.
- **No answer = same as today.** A tied team that doesn't submit before the deadline is
  judged like any timed-out buzz now (host marks it wrong, it costs the clue value).
- The clue is not marked answered and the turn does not pass until every group member
  is judged.
- **Who picks next:** among correct teams, the one with the **earliest
  `response_submitted_at`** (already server-stamped by `submit_buzz_response`). Not tap
  order, since tap order inside 100 ms is noise. This is deliberate: it keeps a reward
  for the fastest confident answer. Use submission order for the pick even if the host
  reads and judges the answers in a different order.
- **Nobody in the group correct:** the clue continues down the normal queue with the
  next buzz outside the group, fresh 15 s, exactly like a whiff today. If the queue is
  empty or times out, no points and turn passes as today.

### Phones

- Tied teams: the answer screen opens for all of them at the same moment with the shared
  timer. Show "Cheers!" so they know it's a tie, not "2nd" / "3rd."
- Answers stay hidden from every other team until the host reveals them.
- Everyone else: a "Cheers!" waiting screen with the tied team names, instead of a queue
  position.
- After judging, each tied phone gets its own correct/wrong feedback as today.

### Projector

- A **CHEERS!** splash (two glasses clinking) with the tied team names.
- As the host judges each answer, show that team's answer and result one at a time.
- Finish with a line saying who picks, for example
  "Couch Potatoes locked it in first, they pick."

### Host

- All tied teams listed together, each with its own timer (see section 4) and its
  submitted answer.
- List them in **reverse tap order** (earliest tapper last) so the default judging order
  builds up to the first tapper. Once judging unlocks, the host can judge in any order;
  judge order is the projector reveal order.
- Correct / Wrong buttons per team, using the existing atomic judgment, disabled until
  the whole group has submitted or the deadline passes.

## 4. Host timers next to team names

- Today the host has no live answer timer for regular clues: the old `judgeStartTime`
  countdown is never started (answer timing moved to phones), and it used `Date.now()`
  rather than `serverNow()`. Retire it.
- For every buzz in the host queue, show a countdown computed from that buzz's
  `response_deadline_at` against `serverNow()`, so it matches the phones.
- Turns red under 5 s.
- Shows **Answered ✓** once `response` is set, so the host can judge immediately.
- Shows **Out of time** at zero.
- Works for the normal single answerer, every Cheers! team at once, and the next team
  after a whiff.

## 5. On fire (visual only)

- **No effect on points or rules.**
- A team catches fire after **5 correct answers since its last reset** (regular clues,
  Cheers! correct answers and Double Taps all count). The count resets to zero at the
  start of each round **and** whenever the team's fire goes out, so a team that gets
  put out needs 5 more to relight.
- Shows: a flame on that team's name on the projector scoreboard and on their phones, plus
  a short "TEAM is on fire" splash when it lights.
- Goes out when: the team is judged wrong, or another team is judged correct on a clue
  the on-fire team also buzzed on and did not get right. In a Cheers! where both are
  correct, the fire stays lit.
- When a fire goes out, a short "fire's out" moment on the projector naming the team that
  did it.
- Resets at the start of each round. Rounds 1 to 3 only.
- Prefer deriving fire state from buzz history in the database so it survives refreshes,
  rather than storing broadcast-only state.

---

## The rules spiel (what Davey says at the start)

> Alright, here's how Tapped In works. I read the clue out loud. When I'm done, your
> button lights up, and the first table to tap in gets to answer. You've got 15 seconds
> to type it in.
>
> Now, the light doesn't come on the second I stop talking. It's random. Sometimes it's
> quick, sometimes it makes you wait. So don't try to time me. Watch your button.
>
> If a bunch of you hit it at basically the same time, like within a tenth of a second,
> that's a Cheers. Everybody in the Cheers answers, and everybody who gets it right gets
> paid. Whoever locks in the right answer first picks next. Wrong answers still cost you,
> so only tap if you know it.
>
> If the table that got in first gets it wrong, it goes to the next table in line.
>
> And last thing. Get five right in a round and your table catches fire. You'll see it up
> on the screen. Everybody else, that's your target. Beat 'em to one and you put 'em out.
>
> Alright. Let's play.

---

## Checking that it worked

Success means **more tables get to play without the night slowing down**, not just
wider buzz gaps. Note that Cheers! lets several teams score on one clue, which can help
the top tables too, so don't assume the standings will get closer. Judge it by
participation.

Baseline from the last four clean nights (10/22, 10/29, 11/12, 11/19): the top 3 teams
took **67 to 74%** of all first taps, and on 11/19 three of the eleven teams that buzzed
never got to answer a clue.

What to track after each night:

- How many distinct teams got to answer at least once, vs. how many buzzed.
- Share of first taps (or answers) taken by the top 3 teams.
- How many Cheers! happened and how big the groups were.
- Clue length from reveal to judgment, once the per-clue reveal instant is saved, to
  make sure Cheers! isn't dragging the pace.

Participation (read-only):

```sql
with b as (
  select bz.*, (bz.buzzed_at at time zone 'America/Los_Angeles')::date as night
  from buzzes bz join questions q on q.id = bz.question_id
  where q.is_double_tap = false and q.point_value is not null
),
answered as (
  select night, count(distinct team_id) as teams_answered
  from b where status in ('correct','wrong') group by night
),
firsts as (
  select distinct on (question_id) night, question_id, team_id
  from b order by question_id, buzzed_at
),
per_team as (
  select night, team_id, count(*) as n,
         row_number() over (partition by night order by count(*) desc) as rk
  from firsts group by night, team_id
)
select a.night, a.teams_answered,
  (select count(distinct team_id) from b where b.night = a.night) as teams_buzzed,
  round(100.0 * sum(p.n) filter (where p.rk <= 3) / sum(p.n)) as top3_pct_of_first_taps
from answered a join per_team p on p.night = a.night
group by a.night, a.teams_answered order by a.night;
```

Buzz gaps, for comparison with the numbers in "Why" (read-only):

```sql
with ranked as (
  select b.question_id, b.buzzed_at,
         row_number() over (partition by b.question_id order by b.buzzed_at) as rn
  from buzzes b join questions q on q.id = b.question_id
  where q.is_double_tap = false and q.point_value is not null
),
gaps as (
  select (r1.buzzed_at at time zone 'America/Los_Angeles')::date as night,
         extract(epoch from (r2.buzzed_at - r1.buzzed_at)) * 1000 as gap_ms
  from ranked r1 join ranked r2 on r2.question_id = r1.question_id and r2.rn = 2
  where r1.rn = 1
)
select night, count(*) as contested,
  round(percentile_cont(0.5) within group (order by gap_ms)::numeric) as median_gap_ms,
  count(*) filter (where gap_ms < 100) as under_100ms,
  count(*) filter (where gap_ms < 250) as under_250ms
from gaps group by night order by night;
```

---

## Phase 2 (later, do not build yet): The Wheel

Notes so the idea isn't lost:

- **Triggers:** the team that puts out a fire spins. Also one hidden wheel tile per round
  (like a Double Tap); whoever gets it right spins. Not a reward for being on fire, since
  that snowballs the leader.
- **Prize ideas from Davey:** auto-tap (guaranteed first on a clue of their choice),
  steal 500 from another team, gamble wheel (-1x, -0.5x, +0.5x, +1x, +2x of their score).
  Call -1x "lose it all" on the mic so nobody argues about it.
- Add one or two fun slots that don't swing scores (free sticker, you pick the next
  category).
- Visual idea: a spinning tap handle instead of a wheel, to match the board.
