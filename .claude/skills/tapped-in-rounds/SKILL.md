---
name: tapped-in-rounds
description: Weekly trivia round builder for Davey's "Tapped In!" bar trivia game. Use whenever Davey asks to build, draft, refresh, or audit a trivia round, categories, or questions for Tapped In / trivia night. Builds the board from an aired Primetime Celebrity Jeopardy! game with scripts/import_celebrity_game.py, then runs a review loop where Davey discards clues or categories and Claude swaps in pool categories or writes replacement clues in the same category context.
---

# Tapped In! — Weekly Round Builder (Celebrity Jeopardy! import)

One week's game is **3 rounds × 5 categories × 5 clues, plus one Final Tap**. The
board is built from a real, aired **Primetime Celebrity Jeopardy!** game rather than
written from scratch. Aired clues are professionally written and already passed the
show's research desk; that is the point. Claude's job is running the importer,
walking Davey through the board, and writing replacements only for the clues he
throws out.

> The earlier approach (Claude writing all 75 clues to a target solve-rate grid) was
> retired 2026-10-01 — it produced flat, AI-sounding clues. Don't fall back to it.
> The last version is in git history and in `Claude outputs/SKILL_v4-difficulty-retired.md`.

## The tool

`scripts/import_celebrity_game.py` (Python 3, stdlib only). Clue pool:
`data/celeb_pool.tsv`, local, with no network needed. Only `primetime` games are used, since
syndicated celebrity games have two rounds and can't fill a three-round board.

Round mapping is 1:1 on point values, so there is no re-laddering:

| Source round | Board | Values |
|---|---|---|
| Jeopardy! (single) | Round 1 | 100–500 |
| Double Jeopardy! | Round 2 | 200–1000 |
| Triple Jeopardy! | Round 3 | 300–1500 |
| Final Jeopardy! | `final_tap` | — |

What the importer does automatically:

- **Cuts the 6th category** per round (source games have 6, the board takes 5). It drops
  the one with the most unrevealed clues, picture/audio/video clues, and
  already-used answers, and reports why.
- **Flags media clues** ("seen here", "in action", "take a look"…) that can't play on a
  text board. They become `*** MISSING … ***` holes rather than being borrowed from
  another category.
- **Dedupes** against every `rounds/*.json`: repeated answers and category names are reported.
- **Shortens category names** to 14 characters. The machine guesses usually read
  badly, so it writes a renames worklist for Davey to fix.
- **Uses the show's category comments** ("Each response contains…") as the category
  `description`.
- **Writes bare responses** ("Pete Davidson", not "Who is Pete Davidson?"). Players
  don't answer in question form; the response is shown on the host screen for
  judging only. `--question-form` restores "Who/What is".
- **Validates** the output against `docs/content-format.md`: rounds 1/2/3, 5 categories
  each, correct value ladders, names ≤14 chars, Final Tap present. It exits 1 on a schema
  problem.

## Workflow

Name the round `M-D-YY-<slug>` (e.g. `10-8-26-celeb`) and keep the output **and its
three sidecar files** together in `rounds/` so the board can be regenerated at any time:

```
rounds/10-8-26-celeb.json           ← import this
rounds/10-8-26-celeb.md             ← host audit doc
rounds/10-8-26-celeb.renames.json   ← {original category: board name}
rounds/10-8-26-celeb.swaps.json     ← categories pulled from other games
rounds/10-8-26-celeb.tweaks.json    ← descriptions + replacement clues
```

**1. Pick a game.**

```
python scripts/import_celebrity_game.py --list
```

This lists every primetime game, sorted cleanest first, with counts of holes, repeat
answers and schema issues. A "clean" game needs no clue writing. Default to the
cleanest game not yet used (check `rounds/*-celeb.*` and the audit docs' source
line) and tell Davey which one and why. Let him pick otherwise.

**2. First build.**

```
python scripts/import_celebrity_game.py --game N --md --out rounds/M-D-YY-celeb.json
```

Read the printed report to Davey: what got cut, auto-shortened names, holes, repeats.

**3. Fix category names.** Edit the generated `.renames.json` values. Each must be 14 characters
or fewer, readable on a phone tap handle, and keep the gimmick obvious (`"N-I-A-L" AIN'T A RIVER
IN EGYPT` → `N-I-A-L Words`). Re-run with `--renames`. Propose names and let
Davey veto them.

**4. Review the board with Davey.** Go round by round. Show each category's five clues
and responses. Davey discards whatever he doesn't like, at two levels:

- **Whole category** → swap in a complete category from another game at the same
  value band:
  ```
  python scripts/import_celebrity_game.py --game N --candidates 2 --count 25
  ```
  This lists complete, media-free, non-repeating categories for that round. Offer 3–5 that
  fit the board's mix. Record his pick in `.swaps.json`:
  ```json
  [{"round": 2, "replace": "Bacon Degrees", "from_date": "2025-04-16",
    "category": "PATENTS", "name": "Patents"}]
  ```
  `replace` is the current board name, and `category` is the source name exactly as listed.

- **Single clue** (weak, dated, too obscure, or a hole) → Claude writes a replacement
  **in the same category's context**. It must match the category's gimmick, sit at roughly the
  same difficulty as the slot (harder as value rises), and avoid duplicating another
  answer on the board. Record it in `.tweaks.json`:
  ```json
  {"clues": [{"round": 2, "category": "Nature", "point_value": 600,
              "answer": "Native to Carolina bogs, this plant snaps shut when its trigger hairs are touched twice.",
              "correct_question": "a Venus flytrap",
              "why": "original was a video clue"}]}
  ```
  `category` is the board name *after* renames and swaps.

**5. Descriptions.** Every category, Final Tap included, gets a short read-aloud line in
`.tweaks.json` → `"descriptions": {"Board Name": "…"}`. Gimmick categories must explain
the gimmick ("Every answer contains the letters N, I, A, L in that order"). The host
reads these at the round-start reveal. They show on the host screen only.

**6. Rebuild and hand off.**

```
python scripts/import_celebrity_game.py --game N --md --out rounds/M-D-YY-celeb.json \
  --renames rounds/M-D-YY-celeb.renames.json \
  --swaps rounds/M-D-YY-celeb.swaps.json \
  --tweaks rounds/M-D-YY-celeb.tweaks.json
```

It must end with `Schema OK` and no `!! HOLES`. Edits always go into the sidecar files
and are followed by a re-run; never hand-edit the output JSON, or the next regenerate will
wipe the edit. Davey imports the JSON from the host lobby.

## Rules for clues Claude writes

These apply only to replacements and hole-fills. Aired clues are taken as-is.

1. **Jeopardy format.** It's a declarative clue that must not contain or telegraph the response.
2. **≤150 characters**, aim for 100–130. It gets read aloud.
3. **Fact-check it** against a real source and give Davey the link. The audit doc
   states that aired clues weren't re-verified and rewrites are on us.
4. **Recognizable answers.** A bar crowd must have heard of the answer. Hard means
   hard to recall, never "who?".
5. **Fit the column.** Match the category's gimmick, tone and the slot's value, and keep it
   in the voice of the surrounding aired clues so it doesn't stick out as AI-written.

## Checks before handing off

- The report's **"Check the response form"** list in the `.md` only matters with
  `--question-form`. With bare answers, skip it.
- **Repeat answers** in the report: swap or replace the clue unless Davey okays the repeat.
- Category names are unique on the board and none are repeats of recent weeks.
- Final Tap: the aired Final Jeopardy is used as-is. `.tweaks.json` can set its
  description but **cannot replace its clue** (clue overrides only target rounds 1–3).
  If Davey rejects the final, tell him the importer needs a small change before writing a
  replacement. Don't hand-edit the JSON.
