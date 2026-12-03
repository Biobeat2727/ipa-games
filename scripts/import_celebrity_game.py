#!/usr/bin/env python3
"""
Tapped In! — Celebrity Jeopardy! board importer.

Turns one Primetime Celebrity Jeopardy! game into a Tapped In! import file
matching docs/content-format.md. Round mapping is 1:1 on point values:

    single  100- 500  -> Round 1
    double  200-1000   -> Round 2
    triple  300-1500   -> Round 3
    final              -> final_tap

Source games have 6 categories per round; Tapped In! boards take 5, so the
importer cuts the weakest category per round and reports what it cut and why.

Usage
    python scripts/import_celebrity_game.py --list
    python scripts/import_celebrity_game.py --game 12
    python scripts/import_celebrity_game.py --game 12 --out rounds/9-24-26-celeb.json

Data file: data/celeb_pool.tsv (ships with the repo, no network needed).
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
DEFAULT_POOL = os.path.join(REPO, "data", "celeb_pool.tsv")
DEFAULT_ROUNDS_DIR = os.path.join(REPO, "rounds")

MAX_CATEGORY_NAME = 14
ROUND_MAP = {"single": 1, "double": 2, "triple": 3}
EXPECTED_VALUES = {
    1: [100, 200, 300, 400, 500],
    2: [200, 400, 600, 800, 1000],
    3: [300, 600, 900, 1200, 1500],
}

# Clues the app cannot render: they lean on a picture, video or audio cue.
MEDIA_RE = re.compile(
    r"(?i)(\b(seen here|heard here|shown here|pictured here|this clue|"
    r"in this video|audio clue|video clue|in action)\b"
    r"|here'?s (this|the|that)\b|take a look|we'?ll show you|watch (this|the)\b)"
)

# Tokens kept verbatim when title-casing an ALL-CAPS category name.
ACRONYMS = {
    "TV", "US", "USA", "UK", "NFL", "NBA", "MLB", "NHL", "CEO", "DJ", "MC",
    "UFO", "FBI", "CIA", "NASA", "ABC", "CBS", "NBC", "HBO", "MTV", "PBS",
    "AKA", "OK", "AI", "PC", "ID", "SOS", "IQ", "LA", "NY", "DC", "AM", "PM",
    "BC", "AD", "EP", "LP", "RIP", "ATM", "GPS", "SUV", "WWE", "NCAA",
}
LOWER_WORDS = {
    "a", "an", "the", "and", "but", "or", "nor", "for", "so", "yet",
    "at", "by", "in", "of", "on", "to", "up", "as", "off", "out", "per",
    "via", "with", "from", "into", "over", "than", "that",
}
# Dropped first when a name is too long, in this order.
FILLER = ["the ", " the ", " of ", " and ", " a ", " an ", " in ", " to "]


# --------------------------------------------------------------------------
# text cleanup
# --------------------------------------------------------------------------

def clean_text(s: str) -> str:
    """Undo TSV/J-Archive escaping and normalise whitespace."""
    if not s:
        return ""
    s = s.replace('\\"', '"').replace("\\'", "'").replace("\\\\", "\\")
    s = re.sub(r"<[^>]+>", "", s)           # defensive: no HTML in the pool today
    s = s.replace(" ", " ")
    s = re.sub(r"\s+", " ", s).strip()
    return s


def titlecase_category(name: str) -> str:
    """J-Archive ships ALL CAPS; Tapped In! boards use title case."""
    name = clean_text(name)
    if not name:
        return name
    # Already mixed case? Leave the author's intent alone.
    if name != name.upper():
        return name
    words = name.split(" ")
    out = []
    for i, w in enumerate(words):
        bare = re.sub(r"[^A-Za-z]", "", w)
        if bare.upper() in ACRONYMS and len(bare) >= 2:
            out.append(w)
        elif w.lower().strip(".,!?\"'") in LOWER_WORDS and i != 0:
            out.append(w.lower())
        else:
            out.append(w[:1].upper() + w[1:].lower())
    return " ".join(out)


def shorten_category(name: str, limit: int = MAX_CATEGORY_NAME):
    """
    Fit a category name inside the mobile tap-handle limit.
    Returns (name, note_or_None). Never returns something longer than `limit`.
    """
    original = name
    if len(name) <= limit:
        return name, None

    # 1. Drop a leading article.
    candidate = re.sub(r"^(The|A|An)\s+", "", name)
    if len(candidate) <= limit:
        return candidate, f'shortened from "{original}"'

    # 2. Drop interior filler words, longest-first.
    trimmed = candidate
    for f in FILLER:
        if len(trimmed) <= limit:
            break
        trimmed = re.sub(re.escape(f), " ", trimmed, flags=re.I)
        trimmed = re.sub(r"\s+", " ", trimmed).strip()
    if len(trimmed) <= limit:
        return trimmed, f'shortened from "{original}"'

    # 3. Truncate on a word boundary.
    words = trimmed.split(" ")
    acc = ""
    for w in words:
        nxt = (acc + " " + w).strip()
        if len(nxt) > limit:
            break
        acc = nxt
    if acc:
        return acc, f'TRUNCATED from "{original}" — rename this one'
    return trimmed[:limit].strip(), f'HARD TRUNCATED from "{original}" — rename this one'


BARE_ANSWERS = True   # players do not answer in question form; --question-form restores it

PERSON_RE = re.compile(r"(?i)\b(he|she|his|her|him|hers|himself|herself)\b")

# Clues that never use a pronoun still name a person by role: "This Founding
# Father...", "This Maine inventor...". Without these the board reads
# "What is Ben Franklin?".
_ROLES = (
    "man|woman|guy|actor|actress|singer|songwriter|musician|rapper|comedian|comic|"
    "author|writer|novelist|poet|playwright|director|producer|artist|painter|"
    "sculptor|composer|conductor|president|senator|governor|mayor|king|queen|"
    "prince|princess|emperor|general|admiral|explorer|inventor|scientist|"
    "physicist|chemist|biologist|astronomer|mathematician|philosopher|economist|"
    "journalist|athlete|quarterback|pitcher|boxer|golfer|skater|swimmer|gymnast|"
    "coach|chef|designer|architect|engineer|entrepreneur|founder|star|host|"
    "anchor|model|dancer|choreographer|activist|leader|saint|pope|statesman|"
    "tycoon|magnate|astronaut|pilot|soldier|spy|outlaw|gangster|detective|"
    "nurse|doctor|surgeon|professor|lawyer|justice|founding father"
)
PERSON_NOUN_RE = re.compile(
    r"(?i)\bthis\s+(?:[\w'-]+\s+){0,3}?(?:" + _ROLES + r")\b")


def phrase_response(clue: str, answer: str) -> str:
    """
    Wrap a bare answer in the expected response form.
    The pool stores answers bare ("Pete Davidson"); the board needs
    "Who is Pete Davidson?" for people and "What is X?" for everything else.
    """
    answer = clean_text(answer)
    if not answer:
        return ""
    if BARE_ANSWERS:
        # Host screen shows this for judging only — no question form needed.
        return re.sub(r"(?i)^(what|who|where|when|which)\s+(is|are|was|were)\s+",
                      "", answer).rstrip("?").strip() or answer
    if answer.lower().startswith(("what ", "who ", "where ", "when ", "which ")):
        return answer if answer.endswith("?") else answer + "?"
    # A quoted answer is a title (song, film, book), never a person — even when
    # the clue is full of pronouns about whoever made it.
    is_title = answer.startswith(('"', "'", "“")) or answer.startswith('("')
    # An answer opening with an article is an object, not a person:
    # "an Emmy", "a mummy". Guards against role nouns in the clue.
    starts_article = re.match(r"(?i)^(a|an|the)\s", answer) is not None
    is_person = (PERSON_RE.search(clue) or PERSON_NOUN_RE.search(clue)) \
        and not starts_article
    stem = "Who is" if (is_person and not is_title) else "What is"
    return f"{stem} {answer}?"


def normalize_answer(s: str) -> str:
    """Normalise a correct_question for duplicate detection."""
    s = clean_text(s).lower()
    s = re.sub(r"^(what|who|where|when|which)\s+(is|are|was|were)\s+", "", s)
    s = re.sub(r"^(a|an|the)\s+", "", s)
    s = re.sub(r"[^a-z0-9 ]", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


# --------------------------------------------------------------------------
# pool loading
# --------------------------------------------------------------------------

def load_pool(path: str):
    if not os.path.exists(path):
        sys.exit(f"Clue pool not found at {path}\n"
                 f"Expected data/celeb_pool.tsv in the repo.")
    with open(path, encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f, delimiter="\t"))
    games = defaultdict(list)
    for r in rows:
        if r.get("era") != "primetime":
            continue  # syndicated games are 2-round; they can't fill a 3-round board
        games[(r["air_date"], r["notes"])].append(r)
    keyed = sorted(games.items(), key=lambda kv: kv[0][0])
    return [{"air_date": k[0], "notes": k[1], "clues": v} for k, v in keyed]


def load_used(rounds_dir: str):
    """Every answer and category name already used in past rounds."""
    used_answers, used_cats = {}, {}
    if not os.path.isdir(rounds_dir):
        return used_answers, used_cats
    for fn in sorted(os.listdir(rounds_dir)):
        if not fn.endswith(".json"):
            continue
        p = os.path.join(rounds_dir, fn)
        try:
            with open(p, encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue  # sidecar files (e.g. *.swaps.json) are lists, not boards

        def note(store, key, where):
            if key and key not in store:
                store[key] = where

        for rnd in data.get("rounds", []) or []:
            for cat in rnd.get("categories", []) or []:
                note(used_cats, (cat.get("name") or "").strip().lower(), fn)
                for q in cat.get("questions", []) or []:
                    note(used_answers, normalize_answer(q.get("correct_question", "")), fn)
        ft = data.get("final_tap") or data.get("final_jeopardy")
        if isinstance(ft, dict):
            note(used_cats, (ft.get("category") or "").strip().lower(), fn)
            note(used_answers, normalize_answer(ft.get("correct_question", "")), fn)
    used_answers.pop("", None)
    used_cats.pop("", None)
    return used_answers, used_cats


# --------------------------------------------------------------------------
# board construction
# --------------------------------------------------------------------------

def resolve_name(raw_cat, renames, report, round_no):
    """
    Decide a category's board name. A hand-written name in the renames file
    always wins; otherwise fall back to the mechanical shortener and log it,
    because the mechanical result is frequently a poor name.
    """
    raw = clean_text(raw_cat)
    if raw in renames:
        name = renames[raw][:MAX_CATEGORY_NAME]
        report["named"].append({"round": round_no, "original": raw, "name": name})
        return name
    name, note = shorten_category(titlecase_category(raw))
    if note:
        report["renames"].append({"round": round_no, "original": raw,
                                  "name": name, "note": note})
    return name


def build_round(clues, round_no, used_answers, report, renames):
    """Pick 5 of the 6 source categories and lay them out on the value ladder."""
    values = EXPECTED_VALUES[round_no]
    by_cat = defaultdict(dict)
    comments = {}
    for c in clues:
        cat = clean_text(c["category"])
        try:
            val = int(c["clue_value"])
        except (TypeError, ValueError):
            continue
        if val not in values:
            continue
        by_cat[cat][val] = c
        if c.get("comments") and cat not in comments:
            comments[cat] = clean_text(c["comments"])

    scored = []
    for cat, slots in by_cat.items():
        missing = [v for v in values if v not in slots]
        media = [v for v, c in slots.items() if MEDIA_RE.search(clean_text(c["answer"]))]
        dupes = [v for v, c in slots.items()
                 if normalize_answer(c["question"]) in used_answers]
        # Higher penalty = likelier to be the one we cut.
        penalty = (len(missing) * 10) + (len(media) * 6) + (len(dupes) * 3) + \
                  (1 if len(cat) > MAX_CATEGORY_NAME else 0)
        scored.append({"cat": cat, "slots": slots, "missing": missing,
                       "media": media, "dupes": dupes, "penalty": penalty})

    scored.sort(key=lambda s: (-s["penalty"], s["cat"]))
    cut = scored[0] if len(scored) > 5 else None
    keep = scored[1:] if cut else scored
    keep = keep[:5]
    keep.sort(key=lambda s: s["cat"])

    if cut:
        why = []
        if cut["missing"]:
            why.append(f"{len(cut['missing'])} clue(s) never revealed")
        if cut["media"]:
            why.append(f"{len(cut['media'])} picture/audio clue(s)")
        if cut["dupes"]:
            why.append(f"{len(cut['dupes'])} answer(s) already used")
        if not why:
            why.append("6th category, nothing wrong with it")
        report["cuts"].append({"round": round_no, "category": cut["cat"],
                               "reason": "; ".join(why)})

    categories = []
    for s in keep:
        name = resolve_name(s["cat"], renames, report, round_no)
        if name.strip().lower() in report["_used_cats"]:
            report["cat_repeats"].append({
                "round": round_no, "name": name,
                "seen_in": report["_used_cats"][name.strip().lower()]})

        questions = []
        for val in values:
            c = s["slots"].get(val)
            if c is None or MEDIA_RE.search(clean_text(c["answer"])):
                # Never borrow across categories — a geography clue in the Pop
                # Music column breaks the category. Flag the slot instead.
                why = "picture/audio clue" if c is not None else "never revealed on air"
                report["holes"].append({"round": round_no, "category": name,
                                        "point_value": val, "why": why})
                questions.append({
                    "point_value": val,
                    "answer": f"*** MISSING ({why}) — write a {name} clue here ***",
                    "correct_question": "",
                })
                continue

            ans = clean_text(c["answer"])
            q = clean_text(c["question"])
            if normalize_answer(q) in used_answers:
                report["answer_repeats"].append({
                    "round": round_no, "category": name, "point_value": val,
                    "answer": q, "seen_in": used_answers[normalize_answer(q)]})
            questions.append({
                "point_value": val,
                "answer": ans,
                "correct_question": phrase_response(ans, q),
            })

        cat_obj = {"name": name, "questions": questions}
        desc = comments.get(s["cat"])
        if desc:
            cat_obj["description"] = desc
        categories.append(cat_obj)

    return {"round": round_no, "categories": categories}


def build_game(game, used_answers, used_cats, renames=None):
    renames = renames or {}
    report = {"cuts": [], "renames": [], "named": [], "holes": [], "swaps": [],
              "descriptions": [], "clue_overrides": [],
              "answer_repeats": [], "cat_repeats": [], "_used_cats": used_cats}
    by_round = defaultdict(list)
    for c in game["clues"]:
        by_round[c["round"]].append(c)

    rounds = []
    for src, no in ROUND_MAP.items():
        if by_round.get(src):
            rounds.append(build_round(by_round[src], no, used_answers, report, renames))

    out = {"rounds": rounds}
    finals = by_round.get("final", [])
    if finals:
        f = finals[0]
        raw = clean_text(f["category"])
        name = resolve_name(raw, renames, report, 4)
        ans = clean_text(f["answer"])
        out["final_tap"] = {
            "category": name,
            "answer": ans,
            "correct_question": phrase_response(ans, f["question"]),
        }
    report.pop("_used_cats", None)
    return out, report


def fetch_category(games, air_date, source_cat, round_no, board_name):
    """Build one board category from another game's category at the same band."""
    src_round = {v: k for k, v in ROUND_MAP.items()}[round_no]
    values = EXPECTED_VALUES[round_no]
    want = clean_text(source_cat).lower()
    for g in games:
        if g["air_date"] != air_date:
            continue
        slots, comment = {}, ""
        for c in g["clues"]:
            if c["round"] != src_round or clean_text(c["category"]).lower() != want:
                continue
            try:
                val = int(c["clue_value"])
            except (TypeError, ValueError):
                continue
            if val in values:
                slots[val] = c
                comment = comment or clean_text(c.get("comments") or "")
        if not slots:
            continue
        missing = [v for v in values if v not in slots]
        if missing:
            raise SystemExit(
                f"Swap source {source_cat} ({air_date}) is missing ${missing} — pick another.")
        questions = []
        for v in values:
            ans = clean_text(slots[v]["answer"])
            questions.append({
                "point_value": v,
                "answer": ans,
                "correct_question": phrase_response(ans, slots[v]["question"]),
            })
        cat = {"name": board_name[:MAX_CATEGORY_NAME], "questions": questions}
        if comment:
            cat["description"] = comment
        return cat
    raise SystemExit(f"No game aired {air_date} with category {source_cat}.")


def apply_swaps(content, games, swaps, report):
    """Replace named categories with categories drawn from other games."""
    for s in swaps:
        rnd = next((r for r in content["rounds"] if r["round"] == s["round"]), None)
        if rnd is None:
            raise SystemExit(f"Swap targets round {s['round']}, which isn't on this board.")
        idx = next((i for i, c in enumerate(rnd["categories"])
                    if c["name"].lower() == s["replace"].lower()), None)
        if idx is None:
            have = ", ".join(c["name"] for c in rnd["categories"])
            raise SystemExit(
                f"Round {s['round']} has no category \"{s['replace']}\". Present: {have}")
        new_cat = fetch_category(games, s["from_date"], s["category"],
                                 s["round"], s.get("name") or s["category"])
        report["swaps"].append({
            "round": s["round"], "out": rnd["categories"][idx]["name"],
            "in": new_cat["name"], "source": f"{s['category']} ({s['from_date']})"})
        rnd["categories"][idx] = new_cat


def apply_tweaks(content, tweaks, report):
    """
    Host-authored overrides applied after swaps:
      descriptions: {board category name: read-aloud line}
      clues:        [{round, category, point_value, answer?, correct_question?}]
      final_tap:    {category, answer, correct_question, description?, source?}
    Kept in a file so they survive a regenerate.
    """
    final_override = tweaks.get("final_tap")
    if final_override is not None:
        required = ("category", "answer", "correct_question")
        if not isinstance(final_override, dict) or any(
                not isinstance(final_override.get(key), str) or not final_override[key].strip()
                for key in required):
            raise SystemExit("final_tap override requires category, answer and correct_question strings.")
        content["final_tap"] = {key: final_override[key] for key in (*required, "description")
                                if key in final_override}
        report["final_tap_source"] = final_override.get("source", "Host-authored replacement")
    descs = tweaks.get("descriptions", {})
    lookup = {k.strip().lower(): v for k, v in descs.items()}
    for rnd in content["rounds"]:
        for cat in rnd["categories"]:
            d = lookup.get(cat["name"].strip().lower())
            if d:
                cat["description"] = d
                report["descriptions"].append({"round": rnd["round"], "name": cat["name"]})
    ft = content.get("final_tap")
    if ft:
        d = lookup.get(ft["category"].strip().lower())
        if d:
            ft["description"] = d
            report["descriptions"].append({"round": "F", "name": ft["category"]})

    for ov in tweaks.get("clues", []):
        rnd = next((r for r in content["rounds"] if r["round"] == ov["round"]), None)
        if rnd is None:
            raise SystemExit(f"Tweak targets round {ov['round']}, not on this board.")
        cat = next((c for c in rnd["categories"]
                    if c["name"].strip().lower() == ov["category"].strip().lower()), None)
        if cat is None:
            have = ", ".join(c["name"] for c in rnd["categories"])
            raise SystemExit(f"Round {ov['round']} has no \"{ov['category']}\". Present: {have}")
        q = next((q for q in cat["questions"]
                  if q["point_value"] == ov["point_value"]), None)
        if q is None:
            raise SystemExit(f"{ov['category']} has no ${ov['point_value']} slot.")
        before = q["answer"]
        if "answer" in ov:
            q["answer"] = ov["answer"]
        if "correct_question" in ov:
            q["correct_question"] = ov["correct_question"]
        report["clue_overrides"].append({
            "round": ov["round"], "category": cat["name"],
            "point_value": ov["point_value"], "was": before,
            "why": ov.get("why", "replaced by hand")})


    # Run ordering last: clue overrides still target their original source slots.
    layout = tweaks.get("difficulty_order")
    if layout is not None:
        categories = {c["name"]: c for r in content["rounds"] for c in r["categories"]}
        if len(layout) != 3 or any(len(row) != 5 for row in layout):
            raise SystemExit("difficulty_order must contain three rows of five categories.")
        names = [entry["category"] for row in layout for entry in row]
        if len(names) != len(set(names)) or set(names) != set(categories):
            raise SystemExit("difficulty_order must include every category exactly once.")
        reordered = []
        for round_no, row in enumerate(layout, 1):
            ordered_categories = []
            for entry in row:
                cat = categories[entry["category"]]
                by_value = {q["point_value"]: q for q in cat["questions"]}
                order = entry["source_values"]
                if len(order) != 5 or len(set(order)) != 5 or set(order) != set(by_value):
                    raise SystemExit(f"Invalid source_values for {cat['name']}.")
                questions = [dict(by_value[value], point_value=new_value)
                             for value, new_value in zip(order, EXPECTED_VALUES[round_no])]
                ordered_categories.append(dict(cat, questions=questions))
            reordered.append({"round": round_no, "categories": ordered_categories})
        content["rounds"] = reordered
        report["difficulty_order"] = True


def list_candidates(games, round_no, used_answers, exclude_air_date, count):
    """
    Complete, clean categories at one round's value band, pulled from every other
    game in the pool. Used to swap out a category you don't want to run.
    """
    src_round = {v: k for k, v in ROUND_MAP.items()}[round_no]
    values = EXPECTED_VALUES[round_no]
    out = []
    for g in games:
        if g["air_date"] == exclude_air_date:
            continue
        by_cat = defaultdict(dict)
        comments = {}
        for c in g["clues"]:
            if c["round"] != src_round:
                continue
            try:
                val = int(c["clue_value"])
            except (TypeError, ValueError):
                continue
            if val in values:
                by_cat[clean_text(c["category"])][val] = c
                if c.get("comments"):
                    comments.setdefault(clean_text(c["category"]), clean_text(c["comments"]))
        for cat, slots in by_cat.items():
            if len(slots) != len(values):
                continue
            if any(MEDIA_RE.search(clean_text(c["answer"])) for c in slots.values()):
                continue
            if any(normalize_answer(c["question"]) in used_answers for c in slots.values()):
                continue
            out.append({
                "category": cat,
                "air_date": g["air_date"],
                "note": comments.get(cat, ""),
                "answers": [clean_text(slots[v]["question"]) for v in values],
            })
    out.sort(key=lambda c: (len(c["category"]), c["category"]))
    return out[:count] if count else out


def md_escape(s: str) -> str:
    return s.replace("|", "\\|").replace("\n", " ").strip()


def judging_note(response: str) -> str:
    """Surface the source's own alternate-answer hints as host judging notes."""
    notes = []
    if "(" in response and ")" in response:
        notes.append("parenthetical words optional — accept either way")
    if "&" in response or " or " in response.lower():
        notes.append("compound answer — confirm both parts")
    return "; ".join(notes)


def write_markdown(content, report, game, path):
    """Host audit doc, modeled on rounds/bar-trivia-audit-2026-08.md."""
    L = []
    L.append("# Tapped In! — Celebrity Jeopardy! Import")
    L.append("")
    L.append(f"Source: **{md_escape(game['notes'])}** (aired {game['air_date']}).")
    L.append("")
    L.append("Clues come from the aired celebrity game, where the contestants were "
             "actors rather than trivia regulars — the floor is softer than syndicated "
             "Jeopardy! while the top of each ladder still bites. Point values map "
             "straight across with no re-laddering. Category names have been shortened "
             "to fit the 14-character tap handles; the originals are listed in the "
             "audit notes at the bottom.")
    L.append("")
    if report.get("difficulty_order"):
        L[-2] = ("This board combines aired celebrity-game categories and saved clue overrides. "
                 "At the host's request, categories and clues have been reordered by estimated "
                 "bar-crowd difficulty, with points reassigned to each destination round's ladder. "
                 "Difficulty is editorial judgment, not measured solve rates. "
                 "Source-round references in the audit notes describe the original import.")
    L.append("---")
    L.append("")

    ranges = {1: "100 to 500", 2: "200 to 1000", 3: "300 to 1500"}
    for rnd in sorted(content["rounds"], key=lambda r: r["round"]):
        no = rnd["round"]
        L.append(f"## Round {no} — {ranges.get(no, '')}")
        L.append("")

        L.append("### Host script (read at board reveal)")
        L.append("")
        for cat in rnd["categories"]:
            desc = cat.get("description")
            if desc:
                L.append(f"- **{cat['name'].upper()}** — \"{md_escape(desc)}\"")
            else:
                L.append(f"- **{cat['name'].upper()}** — _write a reveal line_")
        L.append("")
        L.append("")

        for cat in rnd["categories"]:
            L.append(f"### {cat['name'].upper()}")
            L.append("")
            if cat.get("description"):
                L.append(f"_{md_escape(cat['description'])}_")
                L.append("")
            L.append("| Value | Clue | Correct response | Notes |")
            L.append("|---:|---|---|---|")
            for q in cat["questions"]:
                note = judging_note(q["correct_question"])
                if not q["correct_question"]:
                    note = "**HOLE — write this clue**"
                L.append(
                    f"| {q['point_value']} | {md_escape(q['answer'])} | "
                    f"**{md_escape(q['correct_question'])}** | {note} |")
            L.append("")
        L.append("")

    ft = content.get("final_tap")
    if ft:
        L.append("## Final Tap")
        L.append("")
        L.append(f"**Category: {ft['category'].upper()}**")
        L.append("")
        L.append(f"> {md_escape(ft['answer'])}")
        L.append("")
        L.append(f"**{md_escape(ft['correct_question'])}**")
        if report.get("final_tap_source"):
            L.append("")
            L.append(f"Host-selected replacement. Fact-check source: {report['final_tap_source']}")
        L.append("")

    L.append("---")
    L.append("")
    L.append("## Audit notes")
    L.append("")

    if report.get("swaps"):
        L.append("**Categories swapped** — pulled from other celebrity games.")
        L.append("")
        for sw in report["swaps"]:
            L.append(f"- Round {sw['round']}: *{md_escape(sw['out'])}* replaced by "
                     f"**{md_escape(sw['in'])}** (source: {md_escape(sw['source'])})")
        L.append("")

    if report["cuts"]:
        L.append("**Categories cut** — the source game has 6 per round, the board takes 5.")
        L.append("")
        for c in report["cuts"]:
            L.append(f"- Round {c['round']}: *{md_escape(c['category'])}* — {c['reason']}")
        L.append("")

    renamed = report["named"] + report["renames"]
    if renamed:
        L.append("**Category names shortened** to fit the 14-character limit.")
        L.append("")
        L.append("| Round | On the board | Original |")
        L.append("|---:|---|---|")
        for r in sorted(renamed, key=lambda x: x["round"]):
            L.append(f"| {r['round']} | {md_escape(r['name'])} | {md_escape(r['original'])} |")
        L.append("")

    if report["holes"]:
        L.append("**Holes — you must write these before the game.**")
        L.append("")
        for h in report["holes"]:
            L.append(f"- Round {h['round']}, {md_escape(h['category'])} ${h['point_value']} ({h['why']})")
        L.append("")

    if report["answer_repeats"]:
        L.append("**Repeat answers** — already used in a past round. Swap or accept the repeat.")
        L.append("")
        for r in report["answer_repeats"]:
            L.append(f"- Round {r['round']}, {md_escape(r['category'])} ${r['point_value']}: "
                     f"{md_escape(r['answer'])} (in `{r['seen_in']}`)")
        L.append("")

    if report["cat_repeats"]:
        L.append("**Repeat category names**")
        L.append("")
        for r in report["cat_repeats"]:
            L.append(f"- Round {r['round']}: {md_escape(r['name'])} (in `{r['seen_in']}`)")
        L.append("")

    whos = []
    for rnd in sorted(content["rounds"], key=lambda r: r["round"]):
        for cat in rnd["categories"]:
            for q in cat["questions"]:
                if q["correct_question"].startswith("Who"):
                    whos.append((rnd["round"], cat["name"], q["correct_question"]))
    ft = content.get("final_tap")
    if ft and ft["correct_question"].startswith("Who"):
        whos.append(("F", ft["category"], ft["correct_question"]))
    if whos:
        L.append("**Check the response form.** \"Who is\" is guessed from the clue's "
                 "pronouns, so a show, place or thing described with \"he\" or \"she\" "
                 "can come out as \"Who is\". Scan this list; anything that is not a "
                 "person should read \"What is\". It only affects how you read it aloud.")
        L.append("")
        for r, cat, q in whos:
            L.append(f"- Round {r}, {md_escape(cat)}: {md_escape(q)}")
        L.append("")

    L.append("**Fact-checking.** These clues aired on Jeopardy! and cleared that show's "
             "research desk, so they are not re-verified here. Anything you rewrite "
             "yourself is on you to check.")
    L.append("")

    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(L))


def validate(content):
    """Re-check the output against docs/content-format.md before anyone imports it."""
    problems = []
    nums = sorted(r["round"] for r in content.get("rounds", []))
    if nums != [1, 2, 3]:
        problems.append(f"rounds present: {nums} (need exactly 1, 2, 3)")
    for r in content.get("rounds", []):
        cats = r.get("categories", [])
        if len(cats) != 5:
            problems.append(f"Round {r['round']}: {len(cats)} categories (need 5)")
        for c in cats:
            if len(c["name"]) > MAX_CATEGORY_NAME:
                problems.append(
                    f"Round {r['round']}: category \"{c['name']}\" is "
                    f"{len(c['name'])} chars (max {MAX_CATEGORY_NAME})")
            vals = [q["point_value"] for q in c.get("questions", [])]
            if vals != EXPECTED_VALUES[r["round"]]:
                problems.append(
                    f"Round {r['round']} / {c['name']}: values {vals} "
                    f"(expected {EXPECTED_VALUES[r['round']]})")
    if "final_tap" not in content:
        problems.append("no final_tap block")
    return problems


def print_report(game, report, problems, out_path):
    print(f"\nSource: {game['notes']}  (aired {game['air_date']})")
    print(f"Output: {out_path}\n")

    def section(title, rows, fmt):
        if not rows:
            return
        print(f"{title} ({len(rows)})")
        for r in rows:
            print("   " + fmt(r))
        print()

    section("CUT — 6th category dropped per round", report["cuts"],
            lambda r: f"R{r['round']}  {r['category']}  — {r['reason']}")
    section("CLUE REPLACED — by hand", report["clue_overrides"],
            lambda r: f"R{r['round']}  {r['category']} ${r['point_value']}  — {r['why']}")
    section("SWAPPED — category pulled from another game", report["swaps"],
            lambda r: f"R{r['round']}  {r['out']} -> {r['in']}  (from {r['source']})")
    section("NAMED — from your renames file", report["named"],
            lambda r: f"R{r['round']}  {r['name']:<15} <- {r['original']}")
    section("!! AUTO-SHORTENED — machine guesses, most will read badly",
            report["renames"],
            lambda r: f"R{r['round']}  {r['name']:<15} <- {r['original']}")
    section("!! HOLES — you must write these", report["holes"],
            lambda r: f"R{r['round']}  {r['category']} ${r['point_value']}  ({r['why']})")
    section("!! REPEAT ANSWERS — already used in a past round", report["answer_repeats"],
            lambda r: f"R{r['round']}  {r['category']} ${r['point_value']}  "
                      f"{r['answer']}  (in {r['seen_in']})")
    section("!! REPEAT CATEGORIES", report["cat_repeats"],
            lambda r: f"R{r['round']}  {r['name']}  (in {r['seen_in']})")

    if problems:
        print("SCHEMA PROBLEMS")
        for p in problems:
            print("   " + p)
        print()
    else:
        print("Schema OK — 3 rounds, 5 categories each, values on the ladder, Final Tap present.\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--list", action="store_true", help="list available games and exit")
    ap.add_argument("--game", type=int, help="game number from --list")
    ap.add_argument("--out", help="output path (default rounds/<air_date>-celeb.json)")
    ap.add_argument("--pool", default=DEFAULT_POOL)
    ap.add_argument("--rounds-dir", default=DEFAULT_ROUNDS_DIR)
    ap.add_argument("--no-dedupe", action="store_true",
                    help="skip the past-rounds repeat check")
    ap.add_argument("--renames", help="JSON file of {original category: board name}")
    ap.add_argument("--md", action="store_true",
                    help="also write the host audit doc beside the JSON")
    ap.add_argument("--question-form", action="store_true",
                    help="write responses as \"What is X?\" instead of bare answers")
    ap.add_argument("--tweaks", help="JSON of descriptions + clue overrides")
    ap.add_argument("--swaps", help="JSON list of category swaps")
    ap.add_argument("--candidates", type=int, choices=[1, 2, 3], metavar="ROUND",
                    help="list swap-in categories for this round, then exit")
    ap.add_argument("--count", type=int, default=25,
                    help="how many candidates to list (0 = all)")
    args = ap.parse_args()

    global BARE_ANSWERS
    BARE_ANSWERS = not args.question_form

    renames = {}
    if args.renames:
        with open(args.renames, encoding="utf-8") as f:
            renames = {clean_text(k): v for k, v in json.load(f).items()}

    games = load_pool(args.pool)

    if args.list or args.game is None:
        used_answers, used_cats = ({}, {}) if args.no_dedupe else load_used(args.rounds_dir)
        print(f"\n{len(games)} Primetime Celebrity Jeopardy! games available")
        print("Sorted cleanest first — a clean game needs no clue writing at all.\n")
        rows = []
        for i, g in enumerate(games, 1):
            content, rep = build_game(g, used_answers, dict(used_cats))
            problems = validate(content)
            rows.append({
                "i": i, "g": g,
                "holes": len(rep["holes"]),
                "dupes": len(rep["answer_repeats"]),
                "bad": len(problems),
            })
        rows.sort(key=lambda r: (r["bad"], r["holes"], r["dupes"], r["i"]))
        for r in rows:
            marks = []
            if r["bad"]:
                marks.append(f"{r['bad']} schema issue(s)")
            if r["holes"]:
                marks.append(f"{r['holes']} clue(s) to write")
            if r["dupes"]:
                marks.append(f"{r['dupes']} repeat answer(s)")
            tag = "  — " + ", ".join(marks) if marks else "  — clean"
            print(f"{r['i']:3}.  {r['g']['air_date']}  {r['g']['notes'][:52]}{tag}")
        clean = sum(1 for r in rows if not r["bad"] and not r["holes"])
        print(f"\n  {clean} of {len(rows)} games import with zero clue writing.")
        print("  Build one with:  python scripts/import_celebrity_game.py --game N\n")
        return

    if args.candidates:
        used_answers, _ = ({}, {}) if args.no_dedupe else load_used(args.rounds_dir)
        exclude = games[args.game - 1]["air_date"] if (
            args.game and 1 <= args.game <= len(games)) else None
        cands = list_candidates(games, args.candidates, used_answers,
                                exclude, args.count)
        print(f"\nSwap-in categories for Round {args.candidates} "
              f"({'/'.join(str(v) for v in EXPECTED_VALUES[args.candidates])})")
        print("Complete 5-clue categories, no media clues, no answers you've used.\n")
        for c in cands:
            fit = "" if len(c["category"]) <= MAX_CATEGORY_NAME else "  [needs a rename]"
            print(f"  {c['category']}{fit}   ({c['air_date']})")
            if c["note"]:
                print(f"      gimmick: {c['note']}")
            print(f"      {' / '.join(c['answers'])}")
            print()
        print(f"  {len(cands)} shown.\n")
        return

    if not 1 <= args.game <= len(games):
        sys.exit(f"--game must be between 1 and {len(games)}")
    game = games[args.game - 1]

    used_answers, used_cats = ({}, {}) if args.no_dedupe else load_used(args.rounds_dir)
    content, report = build_game(game, used_answers, used_cats, renames)

    if args.swaps:
        with open(args.swaps, encoding="utf-8") as f:
            apply_swaps(content, games, json.load(f), report)

    if args.tweaks:
        with open(args.tweaks, encoding="utf-8") as f:
            apply_tweaks(content, json.load(f), report)

    problems = validate(content)

    out_path = args.out or os.path.join(
        args.rounds_dir, f"{game['air_date']}-celeb.json")
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(content, f, indent=2, ensure_ascii=False)
        f.write("\n")

    if args.md:
        md_path = os.path.splitext(out_path)[0] + ".md"
        write_markdown(content, report, game, md_path)
        print(f"Audit doc: {md_path}")

    # Emit a rename worklist so the bad machine names can be fixed and reapplied.
    if report["renames"]:
        stub = os.path.splitext(out_path)[0] + ".renames.json"
        existing = dict(renames)
        for r in report["renames"]:
            existing.setdefault(r["original"], r["name"])
        with open(stub, "w", encoding="utf-8") as f:
            json.dump(existing, f, indent=2, ensure_ascii=False)
            f.write("\n")
        print(f"Rename worklist: {stub}")
        print("   Edit the values (max 14 chars), then re-run with")
        print(f"   --renames {stub}\n")

    print_report(game, report, problems, out_path)
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
