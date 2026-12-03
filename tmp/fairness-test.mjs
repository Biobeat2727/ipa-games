// Fairness update rehearsal: Random light, host answer timers, Cheers!.
// (docs/fairness-update-spec.md sections 1, 3, 4; supabase/fairness_random_light_cheers.sql)
//
// Drives host + projector + 3 solo phones against the LIVE backend:
//   1. Random light: reveal delay varies per clue within 550–1500 ms, phones light together.
//   2. Host timers: countdown per buzz, "Answered ✓", red under 5 s, "Out of time".
//   3. Cheers! ON: two phones tap at the same instant →
//      a) both correct → both paid, earliest submission picks
//      b) both wrong → clue continues to the third team (plus a mid-answer phone refresh)
//      c) one tied team never answers → judging unlocks at the shared deadline
//   4. Cheers! OFF again: a simultaneous tap is a normal 1st/2nd queue.
// Leaves Cheers! OFF and resets the host room at the end.
//
// PREREQUISITES: SQL applied, dev server on http://localhost:4173, signed-in host profile
// (same chrome profile as the other tmp/ tests). Creates a real room — not on a live night.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = 'C:\\Users\\davey\\ipa_game\\rounds\\10-1-26-celeb.json'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const PROJ = path.resolve(DIR, '..')
const SHOTS = path.join(DIR, 'fairness-shots')
const ANSWER_BOX = 'textarea[placeholder="Type your response\u2026"]'
const NAMES = ['F Alpha', 'F Bravo', 'F Charlie']

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok })
  log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' — ' + detail : ''))
}

const env = Object.fromEntries(
  fs.readFileSync(path.join(PROJ, '.env'), 'utf8').split(/\r?\n/)
    .filter(l => l.includes('=') && !l.startsWith('#'))
    .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] })
)
const SB_URL = env.VITE_SUPABASE_URL, SB_KEY = env.VITE_SUPABASE_ANON_KEY
async function rest(q) {
  const res = await fetch(`${SB_URL}/rest/v1/${q}`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } })
  return res.json()
}

async function waitFor(page, fn, arg, timeout = 20000, label = '') {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn, arg)) return true } catch {}
    await sleep(200)
  }
  throw new Error('timeout: ' + label)
}
async function softWait(page, fn, arg, timeout) { try { return await waitFor(page, fn, arg, timeout) } catch { return false } }
const hasText = (p, t, ms, l) => waitFor(p, x => document.body.innerText.toLowerCase().includes(x.toLowerCase()), t, ms, l || t)
const softText = (p, t, ms = 10000) => softWait(p, x => document.body.innerText.toLowerCase().includes(x.toLowerCase()), t, ms)
const pageHas = (p, t) => p.evaluate(x => document.body.innerText.toLowerCase().includes(x.toLowerCase()), t)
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
async function answer(p, text) {
  await waitFor(p, s => !!document.querySelector(s), ANSWER_BOX, 20000, 'answer box')
  await setInput(p, ANSWER_BOX, text)
  await click(p, 'Submit')
}
const ENABLED_TAP = `[...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))`
// Fire TAP IN! on each phone at wall-clock instant at[i] (same machine clock)
async function tapAt(phones, ats) {
  await Promise.all(phones.map((p, i) => p.evaluate(({ at, src }) => {
    const fire = () => {
      const b = eval(src)
      if (!b) { setTimeout(fire, 20); return }
      const r = b.getBoundingClientRect()
      b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }))
    }
    setTimeout(fire, Math.max(0, at - Date.now()))
  }, { at: ats[i], src: ENABLED_TAP })))
}
// Host queue row helpers (rows are <li> holding the team name in p.font-semibold)
const rowState = (host, name) => host.evaluate(n => {
  const li = [...document.querySelectorAll('li')].find(l => l.querySelector('p.font-semibold')?.innerText.trim() === n)
  if (!li) return null
  const judge = [...li.querySelectorAll('button')].find(b => b.innerText.trim() === 'Judge')
  return { text: li.innerText, judge: judge ? (judge.disabled ? 'disabled' : 'enabled') : 'none', red: !!li.querySelector('.text-red-400') }
}, name)
async function judgeRow(host, name, outcome) {
  await waitFor(host, n => {
    const li = [...document.querySelectorAll('li')].find(l => l.querySelector('p.font-semibold')?.innerText.trim() === n)
    const b = li && [...li.querySelectorAll('button')].find(x => x.innerText.trim() === 'Judge' && !x.disabled)
    if (b) b.click()
    return !!b
  }, name, 25000, `judge ${name}`)
  await click(host, outcome === 'correct' ? '\u2713 Correct' : '\u2717 Wrong')
  await sleep(1500)
}
const roundButtonsSrc = `(() => {
  const heading = [...document.querySelectorAll('p')].find(p => p.innerText.toLowerCase().includes('now playing'))
  const scope = heading ? heading.parentElement : document
  return [...scope.querySelectorAll('button')].filter(b => !b.disabled && b.querySelector('span.font-mono') && !b.innerText.includes('\u{1F37A}'))
})()`
async function pickClue(host) {
  await waitFor(host, src => eval(src).length > 0, roundButtonsSrc, 20000, 'clue available')
  const picked = await host.evaluate(src => { const b = eval(src)[0]; const t = b.innerText.slice(0, 30); b.click(); return t }, roundButtonsSrc)
  return picked.replace(/\s+/g, ' ')
}
async function armed(phones) {
  await Promise.all(phones.map((p, i) => waitFor(p, src => !!eval(src), ENABLED_TAP, 25000, `phone ${i} armed`)))
}

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false, defaultViewport: null,
  userDataDir: path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile'),
  args: ['--window-size=1400,900'], protocolTimeout: 180000,
})
let host
try {
  fs.mkdirSync(SHOTS, { recursive: true })
  host = (await browser.pages())[0]
  host.on('pageerror', e => log('HOST pageerror: ' + e.message))
  await host.setViewport({ width: 1400, height: 900 })
  await host.goto(BASE + '/host', { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => { const t = document.body.innerText.toLowerCase(); return t.includes('create lobby') || t.includes('teams') || t.includes('scoreboard') }, null, 30000, 'host initial')
  if (await pageHas(host, 'Scoreboard')) {
    await click(host, 'New Game'); await click(host, 'Yes'); await sleep(4000)
    await waitFor(host, () => { const t = document.body.innerText.toLowerCase(); return t.includes('create lobby') || t.includes('teams') }, null, 30000, 'after reset')
  }
  if (await pageHas(host, 'Create Lobby')) await click(host, 'Create Lobby')
  await hasText(host, 'Teams', 20000, 'lobby')
  if (!(await pageHas(host, 'R1:'))) {
    await click(host, 'Import JSON')
    await setInput(host, 'textarea', fs.readFileSync(ROUNDS, 'utf8'))
    await click(host, 'Import')
    await hasText(host, 'R1:', 30000, 'content summary')
  }
  const [room] = await rest('rooms?select=id,code&status=neq.finished&order=created_at.desc&limit=1')
  log('lobby ready', room.code)

  const projector = await browser.newPage()
  projector.on('pageerror', e => log('PROJECTOR pageerror: ' + e.message))
  await projector.setViewport({ width: 1400, height: 800 })
  await projector.goto(BASE + '/projector', { waitUntil: 'domcontentloaded' })

  const phones = []
  for (let i = 0; i < 3; i++) {
    const ctx = await browser.createBrowserContext()
    const p = await ctx.newPage()
    p.on('pageerror', e => log(`PHONE ${i} pageerror: ` + e.message))
    await p.setViewport({ width: 375, height: 812, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
    await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
    await hasText(p, 'How are you playing?', 40000, `phone ${i} choose mode`)
    await click(p, 'On my own')
    await setInput(p, 'input[placeholder="Your name"]', NAMES[i])
    await click(p, "Let's Go")
    await hasText(p, "You're in", 20000, `phone ${i} lobby`)
    phones.push(p)
  }
  const [A, B, C] = phones
  const teams = await rest(`teams?select=id,name,score&room_id=eq.${room.id}`)
  const teamId = n => teams.find(t => t.name === n)?.id
  const score = async n => (await rest(`teams?select=score&id=eq.${teamId(n)}`))[0]?.score
  log('3 phones joined')

  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game screen')
  await sleep(2000)
  if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip'); await sleep(1500) }

  // Cheers! starts OFF
  if (await pageHas(host, 'Cheers! ON')) { await click(host, '\u{1F942} Cheers!'); await sleep(1500) }
  record('Cheers! switch starts OFF (host button + app_settings)', (await rest('app_settings?select=cheers_enabled'))[0]?.cheers_enabled === false && await pageHas(host, 'Cheers! OFF'))

  // ── 1 + 2. Random light and host timers (Cheers! OFF) ─────────────────────
  const delays = []
  for (let c = 0; c < 4; c++) {
    const picked = await pickClue(host)
    await waitFor(host, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim().startsWith('Open Buzzer')), null, 20000, 'open buzzer btn')
    // Every phone records the instant its TAP IN! turns live
    await Promise.all(phones.map(p => p.evaluate(src => {
      window.__lit = null
      const id = setInterval(() => { if (eval(src)) { window.__lit = Date.now(); clearInterval(id) } }, 4)
    }, ENABLED_TAP)))
    const t0 = await host.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim().startsWith('Open Buzzer')); const t = Date.now(); b.click(); return t })
    await Promise.all(phones.map((p, i) => waitFor(p, () => window.__lit !== null, null, 20000, `phone ${i} lit`)))
    const lit = await Promise.all(phones.map(p => p.evaluate(() => window.__lit)))
    const d = lit.map(x => x - t0)
    delays.push(Math.round(d.reduce((a, b) => a + b) / d.length))
    const spread = Math.max(...lit) - Math.min(...lit)
    log(`clue ${c + 1} "${picked}": light after ${d.join('/')} ms, phone spread ${spread} ms`)
    record(`Random light clue ${c + 1}: delay within 550–1500 ms (+150 ms slack)`, d.every(x => x >= 450 && x <= 1650), d.join('/'))
    record(`Random light clue ${c + 1}: phones lit within 150 ms of each other`, spread <= 150, `${spread} ms`)

    if (c === 0) {
      // Host timers: A buzzes and answers, C buzzes 500 ms later and never answers, B sits out
      const now = Date.now()
      await tapAt([A, C], [now + 100, now + 600])
      await answer(A, 'timer test A')
      await waitFor(host, n => [...document.querySelectorAll('li')].some(l => l.innerText.includes(n)), NAMES[2], 15000, 'C in host queue')
      const a = await rowState(host, NAMES[0]); const cRow = await rowState(host, NAMES[2])
      record('Host timer: answered team shows "Answered ✓"', /Answered ✓/.test(a?.text ?? ''), a?.text?.replace(/\n/g, ' | '))
      record('Host timer: unanswered team shows a live countdown (no "Out of time" yet)', /\b1[0-5]\b/.test(cRow?.text ?? '') && !/Out of time/.test(cRow?.text ?? ''), cRow?.text?.replace(/\n/g, ' | '))
      await host.screenshot({ path: path.join(SHOTS, 'host-timers.png') })
      const redOk = await softWait(host, n => {
        const li = [...document.querySelectorAll('li')].find(l => l.querySelector('p.font-semibold')?.innerText.trim() === n)
        return !!li && !!li.querySelector('span.text-red-400') && /\b[1-4]\b/.test(li.innerText)
      }, NAMES[2], 16000)
      record('Host timer: turns red under 5 s', redOk)
      const outOk = await softWait(host, n => [...document.querySelectorAll('li')].find(l => l.querySelector('p.font-semibold')?.innerText.trim() === n)?.innerText.includes('Out of time'), NAMES[2], 8000)
      record('Host timer: shows "Out of time" at zero', outOk)
      await host.screenshot({ path: path.join(SHOTS, 'host-out-of-time.png') })
      await judgeRow(host, NAMES[0], 'correct')
    } else {
      const now = Date.now()
      await tapAt([A], [now + 50])
      await answer(A, 'quick')
      await judgeRow(host, NAMES[0], 'correct')
    }
    await sleep(2500)
  }
  const range = Math.max(...delays) - Math.min(...delays)
  record('Random light: delay differs between clues (range > 150 ms over 4 clues)', range > 150, `delays ${delays.join(', ')} ms`)

  // ── 3. Cheers! ON ──────────────────────────────────────────────────────────
  await click(host, '\u{1F942} Cheers!')
  await hasText(host, 'Cheers! ON', 10000)
  record('Cheers! switch ON from host screen writes app_settings', (await rest('app_settings?select=cheers_enabled'))[0]?.cheers_enabled === true)

  // Open a clue and make A+B tie; retries if the network split them > 100 ms
  async function makeTie(label) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      await pickClue(host)
      await click(host, 'Open Buzzer')
      await armed(phones)
      const at = Date.now() + 400
      await tapAt([A, B, C], [at, at, at + 500])
      await sleep(1500)
      const [r] = await rest(`rooms?select=current_question_id&id=eq.${room.id}`)
      const buzzes = await rest(`buzzes?select=team_id,cheers,buzzed_at,response_deadline_at&question_id=eq.${r.current_question_id}&order=buzzed_at`)
      const tied = buzzes.filter(b => b.cheers)
      const gap = buzzes.length >= 2 ? new Date(buzzes[1].buzzed_at) - new Date(buzzes[0].buzzed_at) : null
      if (tied.length === 2 && tied.some(b => b.team_id === teamId(NAMES[0])) && tied.some(b => b.team_id === teamId(NAMES[1]))) {
        log(`${label}: tie on attempt ${attempt} (gap ${gap} ms)`)
        return { qId: r.current_question_id, buzzes }
      }
      log(`${label}: attempt ${attempt} no A+B tie (gap ${gap} ms, cheers rows ${tied.length}); clearing clue`)
      // Not a tie — finish the clue the normal way and try again
      for (const n of NAMES) { const p = phones[NAMES.indexOf(n)]; if (await p.$(ANSWER_BOX)) await answer(p, 'x').catch(() => {}) }
      await judgeRow(host, (await host.evaluate(() => {
        const li = [...document.querySelectorAll('li')].find(l => [...l.querySelectorAll('button')].some(b => b.innerText.trim() === 'Judge' && !b.disabled))
        return li?.querySelector('p.font-semibold')?.innerText.trim()
      })), 'correct')
      await sleep(2500)
    }
    throw new Error(`${label}: could not produce an A+B tie in 3 tries`)
  }

  // 3a. Both correct → both paid, earliest submission (B here) picks
  {
    const { buzzes } = await makeTie('3a')
    const tied = buzzes.filter(b => b.cheers)
    const first = new Date(buzzes[0].buzzed_at).getTime()
    record('3a DB: tied teams share deadline = first + 15.25 s', tied.every(b => new Date(b.response_deadline_at).getTime() === first + 15250))
    record('3a DB: late third team is not in the group', buzzes.find(b => b.team_id === teamId(NAMES[2]))?.cheers === false)
    record('3a Phone A: "CHEERS! Type fast!"', await softText(A, 'CHEERS! Type fast!'))
    record('3a Phone B: "CHEERS! Type fast!"', await softText(B, 'CHEERS! Type fast!'))
    record('3a Projector: CHEERS! with both tied names', await softWait(projector, n => { const t = document.body.innerText; return t.includes('CHEERS!') && t.includes(n[0]) && t.includes(n[1]) }, NAMES, 10000))
    await projector.screenshot({ path: path.join(SHOTS, 'projector-cheers.png') })
    record('3a Host: CHEERS! header', await softText(host, 'CHEERS! 2 teams tied'))
    const sA = await score(NAMES[0]), sB = await score(NAMES[1])
    await answer(B, 'B first')
    await sleep(600)
    const lockedA = await rowState(host, NAMES[0]), lockedB = await rowState(host, NAMES[1])
    record('3a Host: tied Judge buttons disabled while a tied team is still answering', lockedA?.judge === 'disabled' && lockedB?.judge === 'disabled', `${lockedA?.judge}/${lockedB?.judge}`)
    record('3a Phone B after submit: "Tied with" the other team', await softText(B, `Tied with ${NAMES[0]}`))
    await answer(A, 'A second')
    await answer(C, 'C late')
    record('3a Phone C (outside group): sees CHEERS! line', await softText(C, 'CHEERS!'))
    await C.screenshot({ path: path.join(SHOTS, 'phone-c-cheers.png') })
    await B.screenshot({ path: path.join(SHOTS, 'phone-b-tied.png') })
    record('3a Host: Judge unlocks once both tied teams answered', await softWait(host, n => n.every(name => {
      const li = [...document.querySelectorAll('li')].find(l => l.querySelector('p.font-semibold')?.innerText.trim() === name)
      return [...(li?.querySelectorAll('button') ?? [])].some(b => b.innerText.trim() === 'Judge' && !b.disabled)
    }), NAMES.slice(0, 2), 5000))
    const cJudge = (await rowState(host, NAMES[2]))?.judge
    record('3a Host: third team cannot be judged before the group', cJudge === 'none' || cJudge === 'disabled', cJudge)
    await host.screenshot({ path: path.join(SHOTS, 'host-cheers.png') })
    await judgeRow(host, NAMES[0], 'correct')
    const [mid] = await rest(`rooms?select=current_question_id&id=eq.${room.id}`)
    record('3a Clue stays live after first tied judgment', !!mid.current_question_id)
    record('3a Phone A: Correct!', await softText(A, 'Correct!'))
    await judgeRow(host, NAMES[1], 'correct')
    await sleep(2000)
    const [after] = await rest(`rooms?select=current_question_id,current_turn_team_id&id=eq.${room.id}`)
    const pts = (await score(NAMES[0])) - sA, ptsB = (await score(NAMES[1])) - sB
    record('3a Both tied teams paid the clue value', pts > 0 && pts === ptsB, `${pts}/${ptsB}`)
    record('3a Clue closed after whole group judged', after.current_question_id === null)
    record('3a Earliest correct submission (B) picks next', after.current_turn_team_id === teamId(NAMES[1]))
    await sleep(1500)
  }

  // 3b. Both wrong → clue continues to C; tied phone refresh mid-answer
  {
    await makeTie('3b')
    await B.reload({ waitUntil: 'domcontentloaded' })
    record('3b Phone B refresh mid-answer: still "CHEERS! Type fast!"', await softText(B, 'CHEERS! Type fast!', 15000))
    await B.screenshot({ path: path.join(SHOTS, 'phone-b-after-refresh.png') })
    const sA = await score(NAMES[0]), sB = await score(NAMES[1]), sC = await score(NAMES[2])
    await answer(A, 'wrong A'); await answer(B, 'wrong B'); await answer(C, 'right C')
    await judgeRow(host, NAMES[1], 'wrong')
    await judgeRow(host, NAMES[0], 'wrong')
    const [mid] = await rest(`rooms?select=current_question_id&id=eq.${room.id}`)
    record('3b Both tied wrong: clue continues', !!mid.current_question_id)
    record('3b Third team becomes next up (Judge enabled)', (await rowState(host, NAMES[2]))?.judge === 'enabled')
    await judgeRow(host, NAMES[2], 'correct')
    await sleep(2000)
    const [after] = await rest(`rooms?select=current_question_id,current_turn_team_id&id=eq.${room.id}`)
    const dA = (await score(NAMES[0])) - sA, dB = (await score(NAMES[1])) - sB, dC = (await score(NAMES[2])) - sC
    record('3b Scores: tied teams lose the value, C gains it', dA < 0 && dA === dB && dC === -dA, `${dA}/${dB}/${dC}`)
    record('3b C picks next, clue closed', after.current_question_id === null && after.current_turn_team_id === teamId(NAMES[2]))
    await sleep(1500)
  }

  // 3c. One tied team never answers → unlock at the shared deadline
  {
    const { buzzes } = await makeTie('3c')
    const deadline = new Date(buzzes.find(b => b.cheers).response_deadline_at).getTime()
    await answer(A, 'only A')
    await answer(C, 'C too')
    await sleep(1000)
    record('3c Host: still locked while B can answer', (await rowState(host, NAMES[1]))?.judge === 'disabled')
    const unlocked = await softWait(host, n => {
      const li = [...document.querySelectorAll('li')].find(l => l.querySelector('p.font-semibold')?.innerText.trim() === n)
      return [...(li?.querySelectorAll('button') ?? [])].some(b => b.innerText.trim() === 'Judge' && !b.disabled)
    }, NAMES[1], 25000)
    const late = Date.now() - deadline
    record('3c Host: Judge unlocks after the shared deadline (B never answered)', unlocked && late > 0 && late < 3000, `${late} ms after deadline`)
    record('3c Host: B row shows "Out of time"', /Out of time/.test((await rowState(host, NAMES[1]))?.text ?? ''))
    const sA = await score(NAMES[0]), sB = await score(NAMES[1])
    await judgeRow(host, NAMES[1], 'wrong')
    await judgeRow(host, NAMES[0], 'correct')
    await sleep(2000)
    const [after] = await rest(`rooms?select=current_question_id,current_turn_team_id&id=eq.${room.id}`)
    record('3c No-answer team loses the value, A gains it, A picks', (await score(NAMES[1])) - sB < 0 && (await score(NAMES[0])) - sA > 0 && after.current_turn_team_id === teamId(NAMES[0]) && after.current_question_id === null)
    await sleep(1500)
  }

  // ── 4. Cheers! OFF → normal queue ─────────────────────────────────────────
  await click(host, '\u{1F942} Cheers!')
  await hasText(host, 'Cheers! OFF', 10000)
  record('Cheers! switch OFF writes app_settings', (await rest('app_settings?select=cheers_enabled'))[0]?.cheers_enabled === false)
  {
    await pickClue(host)
    await click(host, 'Open Buzzer')
    await armed(phones)
    const at = Date.now() + 400
    await tapAt([A, B], [at, at])
    await sleep(1500)
    const [r] = await rest(`rooms?select=current_question_id&id=eq.${room.id}`)
    const buzzes = await rest(`buzzes?select=team_id,cheers,buzzed_at&question_id=eq.${r.current_question_id}&order=buzzed_at`)
    log(`OFF clue gap ${buzzes.length >= 2 ? new Date(buzzes[1].buzzed_at) - new Date(buzzes[0].buzzed_at) : '?'} ms`)
    record('OFF: simultaneous taps are not grouped', buzzes.length === 2 && buzzes.every(b => !b.cheers))
    await answer(A, 'a'); await answer(B, 'b')
    const qa = await softText(A, 'in the queue'), qb = await softText(B, 'in the queue')
    const ca = await pageHas(A, 'CHEERS!'), cb = await pageHas(B, 'CHEERS!')
    const txt = async p => (await p.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 160)
    record('OFF: phones show queue positions, no CHEERS!', qa && qb && !ca && !cb,
      `A queue=${qa} cheers=${ca} "${await txt(A)}" | B queue=${qb} cheers=${cb} "${await txt(B)}"`)
    await A.screenshot({ path: path.join(SHOTS, 'off-phone-a.png') }); await B.screenshot({ path: path.join(SHOTS, 'off-phone-b.png') })
    record('OFF: host shows no CHEERS! header', !(await pageHas(host, 'teams tied')))
    const first = NAMES[buzzes[0].team_id === teamId(NAMES[0]) ? 0 : 1]
    await judgeRow(host, first, 'correct')
    await sleep(2000)
    const [after] = await rest(`rooms?select=current_question_id,current_turn_team_id&id=eq.${room.id}`)
    record('OFF: first correct closes clue and picks (old flow)', after.current_question_id === null && after.current_turn_team_id === teamId(first))
  }
} catch (e) {
  record('run completed', false, e.message)
  if (host) await host.screenshot({ path: path.join(SHOTS, 'failure-host.png') }).catch(() => {})
} finally {
  // Always leave the switch OFF
  try {
    if (host && await pageHas(host, 'Cheers! ON')) { await click(host, '\u{1F942} Cheers!'); await sleep(1500) }
  } catch {}
  const s = await rest('app_settings?select=cheers_enabled')
  log('cheers_enabled at exit: ' + JSON.stringify(s))
  const fails = results.filter(r => !r.ok)
  console.log(`RESULT ${results.length - fails.length}/${results.length} passed`)
  if (fails.length) { console.log('FAILED:\n' + fails.map(f => '  ' + f.name).join('\n')); process.exitCode = 1 }
  await sleep(1500)
  await browser.close()
}
