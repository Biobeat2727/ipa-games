// Animation perf probe: fps / jank / main-thread share on a 4x-throttled phone + 2x projector.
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
const SHOTS = path.join(DIR, 'perf-shots')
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


// Frame sampler: rAF timestamps from document start
const FRAMES = () => {
  window.__frames = []
  const tick = t => { window.__frames.push(t); requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
}
async function measure(page, label, ms, during) {
  await page.evaluate(() => { window.__frames = [] })
  const m0 = await page.metrics()
  const t0 = Date.now()
  if (during) await during()
  await sleep(Math.max(0, ms - (Date.now() - t0)))
  const m1 = await page.metrics()
  const frames = await page.evaluate(() => window.__frames.slice())
  const gaps = frames.slice(1).map((t, i) => t - frames[i])
  const secs = (Date.now() - t0) / 1000
  const r = {
    label,
    fps: +(frames.length / secs).toFixed(1),
    jankFrames: gaps.filter(g => g > 50).length,      // visibly stuttered frames
    worstFrameMs: Math.round(Math.max(0, ...gaps)),
    mainThreadPct: Math.round(100 * (m1.TaskDuration - m0.TaskDuration) / secs),
    stylePct: Math.round(100 * (m1.RecalcStyleDuration - m0.RecalcStyleDuration) / secs),
    layoutPct: Math.round(100 * (m1.LayoutDuration - m0.LayoutDuration) / secs),
    scriptPct: Math.round(100 * (m1.ScriptDuration - m0.ScriptDuration) / secs),
  }
  log(JSON.stringify(r))
  results.push(r)
  return r
}
const results = []
const OUT = process.env.PERF_OUT ?? 'perf-results.json'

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
  await projector.evaluateOnNewDocument(FRAMES)
  await projector.setViewport({ width: 1920, height: 1080 })
  await projector.goto(BASE + '/projector', { waitUntil: 'domcontentloaded' })

  // The measured phone: low-end profile (4x CPU slowdown)
  const ctx = await browser.createBrowserContext()
  const phone = await ctx.newPage()
  await phone.evaluateOnNewDocument(FRAMES)
  await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await phone.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
  await hasText(phone, 'How are you playing?', 30000, 'choose mode')
  await click(phone, 'On my own')
  await setInput(phone, 'input[placeholder="Your name"]', 'Perf Phone')
  await click(phone, "Let's Go")
  await hasText(phone, "You're in", 20000, 'joined')
  const other = await joinSolo('Perf Other')
  const cdp = await phone.createCDPSession()
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  const pcdp = await projector.createCDPSession()
  await pcdp.send('Emulation.setCPUThrottlingRate', { rate: 2 })
  await sleep(2000)

  await measure(phone, 'phone lobby (pint)', 5000)

  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game')
  await sleep(2500)
  if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip') }
  await sleep(4000)
  await measure(phone, 'phone board idle', 6000)
  await measure(projector, 'projector board idle', 6000)

  // Clue pick → phone preview zoom
  const currentRoundButtonsSrc = `(() => {
    const heading = [...document.querySelectorAll('p')].find(p => p.innerText.toLowerCase().includes('now playing'))
    const scope = heading ? heading.parentElement : document
    return [...scope.querySelectorAll('button')]
      .filter(b => !b.disabled && b.querySelector('span.font-mono') && !b.innerText.includes('\u{1F37A}'))
  })()`
  await measure(phone, 'phone clue zoom (2s from pick)', 2000, async () => {
    await host.evaluate(src => { const b = eval(src)[0]; b.click() }, currentRoundButtonsSrc)
  })
  await sleep(1500)
  await click(host, 'Open Buzzer')
  await sleep(1200)
  await measure(phone, 'phone buzz window (timer bar)', 5000)
  await measure(projector, 'projector buzz window', 5000)

  fs.writeFileSync(path.join(DIR, OUT), JSON.stringify(results, null, 2))
  log('RESULT saved', OUT)
} catch (e) {
  console.error('ABORTED: ' + e.message)
  process.exitCode = 1
} finally {
  await sleep(1000)
  await browser.close()
  process.exit()
}
