// Buzz latency bench: N solo teams all tap at once on several clues. Each phone
// measures pointerdown -> its answer box appearing (the buzz round trip(s) plus
// render). Run before and after a change to the buzz path and compare.
// LABEL=baseline TEAMS=6 CLUES=6 node tmp/buzz-latency.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = process.env.ROUNDS_JSON ?? 'C:\\Users\\davey\\ipa_game\\rounds\\8-26-26-weekly-round.json'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'kb-shots')
// PHONE=WxH and KB_TOP (where the fake keyboard starts) let one script cover
// big and small phones. Default: 390x844 with the keyboard from y=390.
const [PHONE_W, PHONE_H] = (process.env.PHONE ?? '390x844').split('x').map(Number)
const KB_TOP = Number(process.env.KB_TOP ?? 390)
const SHOT_TAG = process.env.PHONE ?? '390x844'
// Longest Round 1 clues first: the worst case for reading above the keyboard
const R1 = JSON.parse(fs.readFileSync(ROUNDS, 'utf8'))
  .rounds.find(r => r.round === 1).categories.flatMap(c => c.questions.map(q => q.answer ?? q.clue))
const R1_BY_LENGTH = [...R1].sort((a, b) => b.length - a.length)
let LONGEST = R1_BY_LENGTH[0]
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))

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

const ANSWER_BOX = 'textarea[placeholder="Type your response\u2026"]'

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: false,
  defaultViewport: null,
  userDataDir: path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile'),
  args: ['--window-size=1400,900'],
  protocolTimeout: 180000,
})

try {
  fs.mkdirSync(SHOTS, { recursive: true })
  const host = (await browser.pages())[0]
  await host.setViewport({ width: 1400, height: 900 })
  await host.goto(BASE + '/host', { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => {
    const t = document.body.innerText.toLowerCase()
    return t.includes('create lobby') || t.includes('teams') || t.includes('scoreboard')
  }, null, 30000, 'host initial')

  if (await pageHas(host, 'Scoreboard')) {
    await click(host, 'New Game')
    await click(host, 'Yes')
    await sleep(4000)
    await waitFor(host, () => {
      const t = document.body.innerText.toLowerCase()
      return t.includes('create lobby') || t.includes('teams')
    }, null, 30000, 'after reset')
  }
  if (await host.evaluate(() => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'New Game') && document.body.innerText.toLowerCase().includes('teams'))) {
    await click(host, 'New Game')
    await sleep(1200)
  }
  if (await pageHas(host, 'Create Lobby')) await click(host, 'Create Lobby')
  await hasText(host, 'Teams', 20000, 'lobby')

  if (!(await pageHas(host, 'R1:'))) {
    await click(host, 'Import JSON')
    await setInput(host, 'textarea', fs.readFileSync(ROUNDS, 'utf8'))
    await click(host, 'Import')
    await hasText(host, 'R1:', 30000, 'content summary')
  }
  log('lobby ready')

  const players = []
  for (const name of Array.from({ length: Number(process.env.TEAMS ?? 6) }, (_, i) => 'Bench ' + (i + 1))) {
    const ctx = await browser.createBrowserContext()
    const p = await ctx.newPage()
    await p.setViewport({ width: PHONE_W, height: PHONE_H, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
    await hasText(p, 'How are you playing?', 30000, 'choose mode')
    await click(p, 'On my own')
    await setInput(p, 'input[placeholder="Your name"]', name)
    await click(p, "Let's Go")
    await hasText(p, "You're in", 20000, 'player lobby')
    players.push(p)
    log('joined ' + name)
  }

  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game screen')
  await sleep(2000)
  if (await pageHas(host, 'Category Intros')) {
    await click(host, 'Skip intros'); await click(host, 'Skip')
    log('skipped category intros')
    await sleep(1500)
  }


  const CLUES = Number(process.env.CLUES ?? 6)
  const LABEL = process.env.LABEL ?? 'run'
  const all = []
  for (let c = 0; c < CLUES; c++) {
    const picked = await host.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(x => !x.disabled && x.querySelector('span.font-mono') && !x.innerText.includes('\ud83c\udf7a'))
      if (!b) return false
      b.click(); return true
    })
    if (!picked) throw new Error('no clue left to pick')
    await click(host, 'Open Buzzer')
    for (const p of players) {
      await waitFor(p, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'TAP IN!' && !b.hasAttribute('aria-disabled')) && !document.body.innerText.includes('Buzz window closed'), null, 25000, 'live buzzer')
    }
    await Promise.all(players.map(p => p.evaluate(() => {
      window.__lat = new Promise(res => {
        const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))
        const t0 = performance.now()
        b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 187, clientY: 600 }))
        const iv = setInterval(() => {
          if (document.querySelector('textarea[placeholder="Type your response\u2026"]')) { clearInterval(iv); res(Math.round(performance.now() - t0)) }
        }, 5)
        setTimeout(() => { clearInterval(iv); res(null) }, 15000)
      })
    })))
    const lats = await Promise.all(players.map(p => p.evaluate(() => window.__lat)))
    all.push(...lats)
    log(`clue ${c + 1}: ${lats.join(' ')} ms`)
    await click(host, 'Skip')
    for (const p of players) {
      await waitFor(p, () => !document.querySelector('textarea[placeholder="Type your response\u2026"]'), null, 20000, 'back to board')
    }
    await sleep(1500)
  }
  const ok = all.filter(x => x != null).sort((a, b) => a - b)
  const q = f => ok[Math.min(ok.length - 1, Math.floor(f * ok.length))]
  const summary = { label: LABEL, taps: all.length, failed: all.length - ok.length, min: ok[0], median: q(0.5), p90: q(0.9), max: ok[ok.length - 1] }
  console.log('RESULT ' + JSON.stringify(summary))
  fs.appendFileSync(path.join(DIR, 'buzz-latency-results.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...summary, all }) + '\n')
} catch (e) {
  console.error('FAILED: ' + e.message)
  process.exitCode = 1
} finally {
  await sleep(1500)
  await browser.close()
}
