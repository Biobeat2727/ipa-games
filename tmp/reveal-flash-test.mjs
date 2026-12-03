// Category-reveal flash test: headers stay hidden on phones + projector until the host reveals.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import Ably from 'ably'
import { createClient } from '@supabase/supabase-js'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const REPO = 'C:\\Users\\davey\\ipa_game'
const ROUNDS = process.env.ROUNDS_JSON ?? path.join(REPO, 'rounds', '10-1-26-celeb.json')
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'reveal-shots')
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


// Samples every board header ~every 30ms from document start (survives reloads)
const SAMPLER = () => {
  window.__samples = []
  setInterval(() => {
    const ps = [...document.querySelectorAll('p.font-black.uppercase.leading-tight.text-amber-50')]
    if (!ps.length) return
    const shown = ps.filter(p => getComputedStyle(p).opacity !== '0').length
    window.__samples.push({ t: Date.now(), shown, total: ps.length })
  }, 30)
}
const resetSamples = p => p.evaluate(() => { window.__samples = [] })
const samples = p => p.evaluate(() => window.__samples)
function flashReport(s, before) {
  const pre = s.filter(x => x.t < before)
  const bad = pre.filter(x => x.shown > 0)
  return { frames: pre.length, flashFrames: bad.length, firstFlashMs: bad.length ? bad[0].t - pre[0].t : null, maxShown: Math.max(0, ...bad.map(x => x.shown)) }
}

try {
  const host = (await browser.pages())[0]
  await host.setViewport({ width: 1400, height: 900 })
  await host.goto(BASE + '/host', { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => {
    const t = document.body.innerText.toLowerCase()
    return t.includes('create lobby') || t.includes('teams') || t.includes('scoreboard') || t.includes('sign in')
  }, null, 30000, 'host initial')
  if (await pageHas(host, 'Sign in') && !(await pageHas(host, 'Sign out'))) {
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

  const projector = await browser.newPage()
  await projector.evaluateOnNewDocument(SAMPLER)
  await projector.setViewport({ width: 1920, height: 1080 })
  await projector.goto(BASE + '/projector', { waitUntil: 'domcontentloaded' })

  const phones = []
  for (const n of ['Flash One', 'Flash Two', 'Flash Three']) {
    const ctx = await browser.createBrowserContext()
    const p = await ctx.newPage()
    await p.evaluateOnNewDocument(SAMPLER)
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
    await hasText(p, 'How are you playing?', 30000, 'choose mode')
    await click(p, 'On my own')
    await setInput(p, 'input[placeholder="Your name"]', n)
    await click(p, "Let's Go")
    await hasText(p, "You're in", 20000, 'joined ' + n)
    phones.push(p)
  }
  const clients = [['projector', projector], ['phone1', phones[0]], ['phone2', phones[1]], ['phone3', phones[2]]]
  log('3 phones + projector ready')

  async function checkNoFlash(label, beforeT) {
    for (const [name, p] of clients) {
      const r = flashReport(await samples(p), beforeT)
      check(`${label}: ${name} never showed a header before the host revealed`, r.frames > 0 && r.flashFrames === 0,
        `${r.frames} frames sampled${r.flashFrames ? `, ${r.flashFrames} FLASH frames (first at +${r.firstFlashMs}ms, up to ${r.maxShown} headers)` : ''}`)
    }
  }
  async function revealOneAndCheck(label) {
    await click(host, 'Reveal “')
    await sleep(2000)
    for (const [name, p] of clients) {
      const s = await samples(p); const last = s[s.length - 1]
      check(`${label}: ${name} shows exactly 1 header after first reveal`, last && last.shown === 1, last ? `${last.shown}/${last.total}` : 'no samples')
    }
  }
  async function finishIntros(label) {
    while (await buttonExists(host, 'Reveal “')) { await click(host, 'Reveal “'); await sleep(500) }
    await click(host, 'To the board')
    await sleep(2000)
    for (const [name, p] of clients) {
      const s = await samples(p); const last = s[s.length - 1]
      check(`${label}: ${name} shows all headers after intros`, last && last.shown === last.total, last ? `${last.shown}/${last.total}` : 'no samples')
    }
  }

  // ── Round 1 start ──
  for (const [, p] of clients) await resetSamples(p)
  await click(host, 'Start Game')
  await hasText(host, 'Category Intros', 20000, 'R1 intro panel')
  await sleep(5000) // well past the old flash window and the 4s fallback
  await shot(phones[0], 'r1-phone-before-reveal'); await shot(projector, 'r1-projector-before-reveal')
  await checkNoFlash('R1 start', Date.now())
  await revealOneAndCheck('R1')

  // ── Refresh mid-intro: reloaded clients must come back hidden (except the 1 revealed) ──
  for (const [, p] of [clients[0], clients[1]]) await p.reload({ waitUntil: 'domcontentloaded' })
  await sleep(6000)
  for (const [name, p] of [clients[0], clients[1]]) {
    const s = await samples(p)
    const over = s.filter(x => x.shown > 1)
    const last = s[s.length - 1]
    check(`R1 refresh mid-intro: ${name} never showed more than the 1 revealed header`, s.length > 0 && over.length === 0,
      `${s.length} frames${over.length ? `, ${over.length} frames with up to ${Math.max(...over.map(x => x.shown))} shown` : ''}; now ${last?.shown}/${last?.total}`)
  }
  await finishIntros('R1')

  // ── Refresh after intros: board must come back promptly (host answers "done") ──
  const t0 = Date.now()
  await phones[2].reload({ waitUntil: 'domcontentloaded' })
  await waitFor(phones[2], () => { const s = window.__samples || []; const l = s[s.length - 1]; return l && l.shown === l.total }, null, 15000, 'board shown after refresh')
  const showMs = Date.now() - t0
  check('R1 refresh after intros: board shows promptly (not the 4s fallback)', showMs < 3500, `${showMs}ms from reload to all headers shown`)

  // ── Round 2 start ──
  await click(host, 'End Round 1 early'); await click(host, 'End round')
  await click(host, 'Show Scores & Start Round 2')
  await sleep(3000)
  for (const [, p] of clients) await resetSamples(p)
  await click(host, 'Begin Round 2')
  await hasText(host, 'Category Intros', 20000, 'R2 intro panel')
  await sleep(5000)
  await shot(phones[0], 'r2-phone-before-reveal'); await shot(projector, 'r2-projector-before-reveal')
  await checkNoFlash('R2 start', Date.now())
  await revealOneAndCheck('R2')
  await finishIntros('R2')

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
