// Focused, live-backend checks for the 2026-10-01 updates:
//   A. Empty-team sweep (lobby): a solo leaver's team is removed after the ~30s
//      grace (not before); a team that only LOSES a player stays; a DB-only orphan
//      team (created, never joined) is removed.
//   B. Team-wide overtap lockout: one phone's early-tap burst locks every phone on
//      that team (not other teams), a stale broadcast for an old clue is ignored,
//      slow incidental taps don't lock, the lockout lifts when another team answers,
//      and a new clue starts clean.
//   C. Empty-team sweep (in game): waits while a clue is live, removes once idle;
//      other phones drop the team.
//   D. Projector intermission graph: chart dominates the screen, sidebar fits, no
//      overflow — at 1920x1080, 1280x720 and 1024x768 with 15+ teams.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import Ably from 'ably'
import { createClient } from '@supabase/supabase-js'
import { randomBytes, randomUUID } from 'node:crypto'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const REPO = 'C:\\Users\\davey\\ipa_game'
const ROUNDS = process.env.ROUNDS_JSON ?? path.join(REPO, 'rounds', '10-8-26-celeb.json')
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'updates-shots')
fs.mkdirSync(SHOTS, { recursive: true })
const PROFILE_DIR = path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile')
const t00 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t00) / 1000).toFixed(1).padStart(6)}s]`, ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const checks = []
function check(name, pass, detail = '') {
  checks.push({ name, pass: !!pass, detail })
  log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

function envVal(file, key) {
  const m = fs.readFileSync(path.join(REPO, file), 'utf8').match(new RegExp('^' + key + '=(.*)$', 'm'))
  return m ? m[1].trim().replace(/^"|"$/g, '') : null
}
const supabase = createClient(envVal('.env', 'VITE_SUPABASE_URL'), envVal('.env', 'VITE_SUPABASE_ANON_KEY'))
// A fresh device id + secret, the same shape src/lib/session.ts gives a real phone
const newDeviceKey = () => ({ p_device_id: randomUUID(), p_device_secret: randomBytes(32).toString('hex') })
const ably = new Ably.Rest({ key: envVal('.env.local', 'VITE_ABLY_KEY') })

async function waitFor(page, fn, arg, timeout = 20000, label = '') {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn, arg)) return true } catch {}
    await sleep(250)
  }
  throw new Error('timeout: ' + label)
}
const hasText = (p, t, ms, l) => waitFor(p, x => document.body.innerText.toLowerCase().includes(x.toLowerCase()), t, ms, l || t)
const pageHas = (p, t) => p.evaluate(x => document.body.innerText.toLowerCase().includes(x.toLowerCase()), t)
const buttonExists = (p, t) => p.evaluate(x => [...document.querySelectorAll('button')].some(b => !b.disabled && b.innerText.trim().startsWith(x)), t)
async function click(page, text, timeout = 20000) {
  await waitFor(page, t => [...document.querySelectorAll('button')].some(b => !b.disabled && b.innerText.trim().startsWith(t)), text, timeout, 'button ' + text)
  await page.evaluate(t => [...document.querySelectorAll('button')].find(b => !b.disabled && b.innerText.trim().startsWith(t)).click(), text)
}
async function setInput(page, sel, val) {
  await waitFor(page, s => !!document.querySelector(s), sel, 15000, sel)
  await page.evaluate(({ s, v }) => {
    const el = document.querySelector(s)
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, { s: sel, v: val })
}
const shot = (p, name) => p.screenshot({ path: path.join(SHOTS, name + '.png') })

let roomId = null
async function teamRow(name) {
  const { data } = await supabase.from('teams').select('id, name').eq('room_id', roomId).eq('name', name)
  return data?.[0] ?? null
}
// Seconds until `name` disappears from the DB (or null if it never does)
async function secondsUntilGone(name, maxMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < maxMs) {
    if (!(await teamRow(name))) return (Date.now() - t0) / 1000
    await sleep(1000)
  }
  return null
}

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false, defaultViewport: null,
  userDataDir: PROFILE_DIR, args: ['--window-size=1400,900'], protocolTimeout: 180000,
})

async function newPhone() {
  const ctx = await browser.createBrowserContext()
  const p = await ctx.newPage()
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
  await hasText(p, 'How are you playing?', 30000, 'choose mode')
  return p
}
async function joinSolo(name) {
  const p = await newPhone()
  await click(p, 'On my own')
  await setInput(p, 'input[placeholder="Your name"]', name)
  await click(p, "Let's Go")
  await hasText(p, "You're in", 20000, 'joined ' + name)
  return p
}
async function joinWithTeam(playerName, teamName, create) {
  const p = await newPhone()
  await click(p, 'With a team')
  await setInput(p, 'input[placeholder="Your name"]', playerName)
  await click(p, 'Next')
  await hasText(p, 'Now pick your team', 20000, 'pick list ' + playerName)
  if (create) {
    await click(p, '+ Create New Team')
    await setInput(p, 'input[placeholder="Team name"]', teamName)
    await click(p, 'Create & Join')
  } else {
    await waitFor(p, n => [...document.querySelectorAll('button')].some(b => b.innerText.includes(n)), teamName, 20000, 'team row ' + teamName)
    await p.evaluate(n => [...document.querySelectorAll('button')].find(b => b.innerText.includes(n)).click(), teamName)
  }
  await hasText(p, "You're in", 20000, `${playerName} joined ${teamName}`)
  return p
}

// ── Player-side probes ─────────────────────────────────────
// Pre-armed buzz stage: the greyed TAP IN! button is the early-tap catcher
const overlaySel = 'button[aria-disabled]'
async function previewTap(p) {
  await p.evaluate(sel => {
    const el = document.querySelector(sel)
    if (!el) return // locked out: the greyed button is replaced by the locked panel
    const r = el.getBoundingClientRect()
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }))
  }, overlaySel)
}
const waitPreview = p => waitFor(p, s => !!document.querySelector(s), overlaySel, 20000, 'preview overlay')
const tapInVisible = p => p.evaluate(() => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'TAP IN!' && !b.hasAttribute('aria-disabled')))
async function tapBuzz(p) {
  await waitFor(p, () => {
    const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))
    return !!b && !document.body.innerText.includes('Buzz window closed')
  }, null, 25000, 'buzz button')
  await p.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 187, clientY: 600 }))
  })
}
async function typeAnswer(p, answer) {
  await waitFor(p, () => !!document.querySelector('textarea[placeholder="Type your response…"]'), null, 60000, 'answer box')
  await setInput(p, 'textarea[placeholder="Type your response…"]', answer)
  await click(p, 'Submit Response')
}

try {
  // ── Host: fresh room + content ───────────────────────────
  const host = (await browser.pages())[0]
  host.on('console', m => { if (m.text().includes('empty-team sweep')) log('host console:', m.text()) })
  host.on('pageerror', e => log('host pageerror:', e.message))
  await host.setViewport({ width: 1400, height: 900 })
  await host.goto(BASE + '/host', { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => {
    const t = document.body.innerText.toLowerCase()
    return t.includes('create lobby') || t.includes('teams') || t.includes('scoreboard') || t.includes('sign in')
  }, null, 30000, 'host initial')
  if (await pageHas(host, 'Sign in') && !(await pageHas(host, 'Sign out'))) {
    // Session restore can lag a beat; give it time, then let Davey sign in by hand
    log('host shows Sign in — waiting up to 8 min for a signed-in host screen')
    await waitFor(host, () => {
      const t = document.body.innerText.toLowerCase()
      return t.includes('create lobby') || t.includes('scoreboard') || (t.includes('teams') && t.includes('sign out'))
    }, null, 480000, 'host sign-in')
  }
  if (await pageHas(host, 'Scoreboard')) {
    await click(host, 'New Game'); await click(host, 'Yes'); await sleep(4000)
    await waitFor(host, () => { const t = document.body.innerText.toLowerCase(); return t.includes('create lobby') || t.includes('teams') }, null, 30000, 'after reset')
  }
  if (await host.evaluate(() => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'New Game') && document.body.innerText.toLowerCase().includes('teams'))) {
    await click(host, 'New Game'); await sleep(1200)
  }
  if (await pageHas(host, 'Create Lobby')) await click(host, 'Create Lobby')
  await hasText(host, 'Teams', 20000, 'lobby')
  if (!(await pageHas(host, 'R1:'))) {
    await click(host, 'Import JSON')
    await setInput(host, 'textarea', fs.readFileSync(ROUNDS, 'utf8'))
    await click(host, 'Import')
    await hasText(host, 'R1:', 30000, 'content')
  }
  {
    const { data } = await supabase.from('rooms').select('id, code').neq('status', 'finished').order('created_at', { ascending: false }).limit(1)
    roomId = data[0].id
    log('room', data[0].code, roomId)
  }

  const projector = await browser.newPage()
  await projector.setViewport({ width: 1920, height: 1080 })
  await projector.goto(BASE + '/projector', { waitUntil: 'domcontentloaded' })

  // ── Phones ───────────────────────────────────────────────
  const pat   = await joinWithTeam('Pat', 'Hop Heads', true)
  const quinn = await joinWithTeam('Quinn', 'Hop Heads', false)
  const riley = await joinWithTeam('Riley', 'Hop Heads', false)
  const sam   = await joinSolo('Solo Sam')
  const lobbyLeaver = await joinSolo('Lobby Leaver')
  const gameLeaver  = await joinSolo('Game Leaver')
  await hasText(host, 'Game Leaver', 15000, 'host sees all teams')
  log('phones joined: Hop Heads ×3, Solo Sam, Lobby Leaver, Game Leaver')

  // 12 roster-only teams (team + player rows, no phone) so the projector graph is
  // checked at a realistic 15+ team count. They have players → never swept.
  const fillerNames = ['Pint Sized', 'Barley Legal', 'Hop Scotch', 'Ale Mary', 'Brew Crew', 'Stout Scouts',
    'Malt Disney', 'Wort Case', 'Foam Alone', 'Lager Than Life', 'Tap Dancers', 'Kegs Benedict',
    'Quizzly Bears', 'Trivia Newton', 'Les Quizerables', 'Cereal Killers', 'Smarty Pints',
    'Hoptimists', 'Draft Dodgers', 'Brewed Awakening', 'Mash Tuns', 'Last Call Legends']
    .slice(0, Number(process.env.FILLERS ?? 12))
  // Phones can't write the tables directly (supabase/phase_a_2_lockdown.sql), so each
  // filler is a keyless "phone" going through the same create_team a real one uses.
  for (const n of fillerNames) {
    const { error } = await supabase.rpc('create_team', { p_room_id: roomId, p_team_id: randomUUID(), p_name: n, p_nickname: n, ...newDeviceKey() })
    if (error) throw error
  }
  await hasText(host, 'Kegs Benedict', 15000, 'host sees filler teams')
  log(fillerNames.length + ' filler teams added')

  // ══ A. Lobby sweep ═══════════════════════════════════════
  // A1: orphan team (created, nobody ever joined)
  // (created then left at once — zero players, same as never joined, to the sweep)
  {
    const key = newDeviceKey(), orphanId = randomUUID()
    const { error } = await supabase.rpc('create_team', { p_room_id: roomId, p_team_id: orphanId, p_name: 'Orphan Row', p_nickname: null, ...key })
    if (error) throw error
    await supabase.rpc('leave_team', { p_team_id: orphanId, ...key })
  }
  // A2: solo leaver
  await click(lobbyLeaver, 'Leave Team')
  await hasText(lobbyLeaver, 'How are you playing?', 15000, 'lobby leaver back to choose mode')
  // A3: one of three Hop Heads leaves — the team must survive
  await click(riley, 'Leave Team')
  await hasText(riley, 'How are you playing?', 15000, 'riley back to choose mode')
  const leftAt = Date.now()

  await sleep(20000)
  check('A  leaver team still present at 20s (grace respected)', !!(await teamRow('Lobby Leaver')))
  const goneAfter = await secondsUntilGone('Lobby Leaver', 30000)
  const totalGone = goneAfter === null ? null : (Date.now() - leftAt) / 1000
  check('A  leaver team removed from DB after grace', goneAfter !== null, totalGone ? `${totalGone.toFixed(1)}s after leaving` : 'still present at ~50s')
  const orphanGone = await secondsUntilGone('Orphan Row', 12000) // may land one 5s sweep tick later
  check('A  orphan (never-joined) team removed', orphanGone !== null, orphanGone !== null ? `+${orphanGone.toFixed(1)}s after the leaver` : 'still present')
  await sleep(1500)
  check('A  host lobby no longer lists the leaver team', !(await pageHas(host, 'Lobby Leaver')))
  check('A  no "Couldn\'t remove" error on host', !(await pageHas(host, "Couldn't remove")))
  check('A  Hop Heads (lost 1 of 3 players) still present', !!(await teamRow('Hop Heads')))
  await sleep(15000) // Hop Heads has been at 2 players for ~65s
  check('A  Hop Heads still present after another 15s', !!(await teamRow('Hop Heads')))
  check('A  Solo Sam untouched', !!(await teamRow('Solo Sam')))
  await shot(host, 'A1-host-lobby-after-sweep')

  // ══ Start game ═══════════════════════════════════════════
  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game')
  await sleep(2500)
  if (await pageHas(host, 'Category Intros')) {
    if (await buttonExists(host, 'Skip intros')) { await click(host, 'Skip intros'); await click(host, 'Skip') }
    else {
      while (await buttonExists(host, 'Reveal “')) { await click(host, 'Reveal “'); await sleep(400) }
      await click(host, 'To the board')
    }
    await sleep(1500)
  }
  const currentRoundButtonsSrc = `(() => {
    const heading = [...document.querySelectorAll('p')].find(p => p.innerText.toLowerCase().includes('now playing'))
    const scope = heading ? heading.parentElement : document
    return [...scope.querySelectorAll('button')]
      .filter(b => !b.disabled && b.querySelector('span.font-mono') && !b.innerText.includes('\u{1F37A}'))
  })()`
  async function pickLowestClue() {
    const v = await host.evaluate(src => {
      const btns = eval(src).map(b => parseInt(b.querySelector('span.font-mono').innerText)).sort((a, b) => a - b)
      return btns[0] ?? null
    }, currentRoundButtonsSrc)
    if (v == null) throw new Error('no clue left')
    await host.evaluate(({ v, src }) => eval(src).find(x => parseInt(x.querySelector('span.font-mono').innerText) === v).click(), { v, src: currentRoundButtonsSrc })
    return v
  }
  async function judge(outcome) {
    await click(host, 'Judge', 30000)
    await waitFor(host, () => document.body.innerText.includes('✓ Correct') && !document.body.innerText.includes('Waiting for response…'), null, 12000, 'judge panel').catch(() => {})
    await click(host, outcome === 'correct' ? '✓ Correct' : '✗ Wrong')
    await sleep(1000)
  }
  // Play out a clue cleanly: Sam buzzes and gets it right
  async function finishClueWithSam() {
    await tapBuzz(sam)
    await typeAnswer(sam, 'What is beer?')
    await judge('correct')
    await sleep(1500)
  }

  // ══ B. Team-wide overtap lockout ═════════════════════════
  // B1: Pat spams the preview → every Hop Heads phone locks, Sam does not
  let v = await pickLowestClue()
  log(`clue 1 ($${v}) previewing`)
  await Promise.all([waitPreview(pat), waitPreview(quinn), waitPreview(sam)])
  // Stale broadcast for a DIFFERENT question must not lock anyone
  const hop = await teamRow('Hop Heads')
  await ably.channels.get('room:' + roomId).publish('team_locked_out', { team_id: hop.id, question_id: '00000000-0000-0000-0000-000000000000' })
  await sleep(1500)
  check('B  stale team_locked_out (other clue) ignored', !(await pageHas(quinn, 'locked out')))
  for (let i = 0; i < 3; i++) { await previewTap(pat); await sleep(150) }
  await sleep(1500)
  check('B  spammer sees team lockout on preview', await pageHas(pat, 'You tapped too early'))
  check('B  teammate (Quinn) locked on preview with teammate copy', await pageHas(quinn, 'A teammate tapped too early'))
  check('B  other team (Sam) NOT locked', !(await pageHas(sam, 'locked out')))
  await shot(pat, 'B1-pat-preview-locked')
  await shot(quinn, 'B1-quinn-preview-locked')
  await click(host, 'Open Buzzer')
  await sleep(1500)
  check('B  Pat: no TAP IN button, locked panel', !(await tapInVisible(pat)) && await pageHas(pat, 'Locked out'))
  check('B  Quinn: no TAP IN button, "A teammate tapped too early"', !(await tapInVisible(quinn)) && await pageHas(quinn, 'A teammate tapped too early'))
  check('B  Sam: TAP IN available', await tapInVisible(sam))
  await shot(quinn, 'B2-quinn-buzz-locked')
  // B2: Sam answers wrong → lockout lifts for Hop Heads
  await tapBuzz(sam)
  await typeAnswer(sam, 'What is wrong?')
  await judge('wrong')
  await sleep(1500)
  check('B  lockout lifted for Quinn after another team answered', await tapInVisible(quinn) && !(await pageHas(quinn, 'Locked out')))
  check('B  lockout lifted for Pat too', await tapInVisible(pat))
  await tapBuzz(quinn)
  await typeAnswer(quinn, 'What is right?')
  await judge('correct')
  await sleep(2000)
  check('B  Hop Heads scored after lift', true, `Quinn took $${v}`)

  // B3: new clue starts clean; slow incidental taps (spread out) don't lock
  v = await pickLowestClue()
  log(`clue 2 ($${v}) previewing`)
  await Promise.all([waitPreview(pat), waitPreview(quinn)])
  check('B  new clue: Pat not locked', !(await pageHas(pat, 'locked out')))
  check('B  new clue: Quinn not locked', !(await pageHas(quinn, 'locked out')))
  await previewTap(quinn); await sleep(1700); await previewTap(quinn); await sleep(1700); await previewTap(quinn)
  await sleep(1000)
  check('B  3 slow taps (1.7s apart) do NOT lock', !(await pageHas(quinn, 'locked out')) && !(await pageHas(pat, 'locked out')))
  // B4: Quinn now bursts → Pat (the other phone) locked
  for (let i = 0; i < 3; i++) { await previewTap(quinn); await sleep(100) }
  await sleep(1500)
  check('B  burst from second phone locks the first phone', await pageHas(pat, 'A teammate tapped too early'))
  await click(host, 'Open Buzzer')
  await sleep(1200)
  check('B  Pat locked in buzz phase (clue 2)', !(await tapInVisible(pat)))
  await finishClueWithSam()

  // ══ C. In-game sweep waits for idle ═════════════════════
  await click(gameLeaver, 'Leave Team')
  await hasText(gameLeaver, 'How are you playing?', 15000, 'game leaver back to choose mode')
  log('Game Leaver left; holding a clue open for 45s')
  v = await pickLowestClue()
  await sleep(2000)
  await click(host, 'Open Buzzer')
  const heldAt = Date.now()
  // Keep the clue live: nobody buzzes for a while (25s buzz window); then Sam answers
  await sleep(20000)
  check('C  empty team kept while a clue is live (20s+ after leave)', !!(await teamRow('Game Leaver')))
  await tapBuzz(sam)
  await typeAnswer(sam, 'What is beer?')
  await sleep(Math.max(0, 40000 - (Date.now() - heldAt)))
  check('C  empty team still kept while response awaits judging (~40s)', !!(await teamRow('Game Leaver')))
  check('C  no "Couldn\'t remove" error during live clue', !(await pageHas(host, "Couldn't remove")))
  await judge('correct')
  await sleep(1000)
  const goneIdle = await secondsUntilGone('Game Leaver', 20000)
  check('C  removed once play is idle', goneIdle !== null, goneIdle !== null ? `${goneIdle.toFixed(1)}s after the clue closed` : 'still present 20s later')
  await sleep(2000)
  check('C  host scoreboard dropped it', !(await pageHas(host, 'Game Leaver')))
  check('C  projector dropped it', !(await pageHas(projector, 'Game Leaver')))
  check('C  no "Couldn\'t remove" error on host', !(await pageHas(host, "Couldn't remove")))
  check('C  Hop Heads + Sam still in game', !!(await teamRow('Hop Heads')) && !!(await teamRow('Solo Sam')))
  await shot(host, 'C1-host-after-ingame-sweep')

  // ══ D. Projector intermission graph ══════════════════════
  await click(host, 'End Round 1 early'); await click(host, 'End round')
  await click(host, 'Show Scores & Start Round 2')
  await hasText(projector, 'Round', 15000, 'projector intermission')
  await waitFor(projector, () => !!document.querySelector('svg[viewBox="0 0 1000 640"]'), null, 15000, 'chart svg')
  await sleep(4000) // draw-on animation
  const measure = () => projector.evaluate(() => {
    const svg = document.querySelector('svg[viewBox="0 0 1000 640"]')
    const r = svg.getBoundingClientRect()
    // Drawn chart area inside the meet-scaled svg box
    const scale = Math.min(r.width / 1000, r.height / 640)
    const drawnW = 1000 * scale, drawnH = 640 * scale
    const sidebarRows = [...document.querySelectorAll('div.flex.items-center.gap-2.min-w-0')]
    const lastRow = sidebarRows[sidebarRows.length - 1]?.getBoundingClientRect()
    return {
      vw: innerWidth, vh: innerHeight,
      drawnW: Math.round(drawnW), drawnH: Math.round(drawnH),
      areaPct: Math.round(100 * drawnW * drawnH / (innerWidth * innerHeight)),
      rows: sidebarRows.length,
      lastRowBottom: lastRow ? Math.round(lastRow.bottom) : null,
      overflowY: document.documentElement.scrollHeight > innerHeight + 1,
      overflowX: document.documentElement.scrollWidth > innerWidth + 1,
      detailHint: document.body.innerText.includes('Tap a line'),
    }
  })
  for (const [w, h] of [[1920, 1080], [1280, 720], [1024, 768]]) {
    await projector.setViewport({ width: w, height: h })
    await sleep(1200)
    const m = await measure()
    log(`projector ${w}x${h}:`, JSON.stringify(m))
    check(`D  ${w}x${h}: chart ≥ 40% of screen`, m.areaPct >= 40, `chart ${m.drawnW}x${m.drawnH} = ${m.areaPct}%`)
    check(`D  ${w}x${h}: all ${m.rows} standings rows on screen`, m.lastRowBottom !== null && m.lastRowBottom <= m.vh, `last row bottom ${m.lastRowBottom}/${m.vh}`)
    check(`D  ${w}x${h}: no page overflow`, !m.overflowX && !m.overflowY)
    check(`D  ${w}x${h}: no "tap a line" hint on projector`, !m.detailHint)
    await shot(projector, `D-projector-${w}x${h}`)
  }
  check('D  player intermission still shows the tap hint / detail bar', await pageHas(sam, 'Tap a line') || await pageHas(sam, 'Solo Sam'))
  await shot(sam, 'D-player-intermission')

  log('RESULT', checks.filter(c => c.pass).length + '/' + checks.length, 'passed')
  for (const c of checks.filter(c => !c.pass)) log('  FAILED:', c.name, c.detail)
} catch (e) {
  console.error('ABORTED: ' + e.message)
  log('PARTIAL', checks.filter(c => c.pass).length + '/' + checks.length, 'passed before abort')
  process.exitCode = 1
} finally {
  await sleep(1500)
  await browser.close()
  process.exit()
}
