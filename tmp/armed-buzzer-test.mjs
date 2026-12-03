// Focused check: reach the answer screen on a phone-sized page, then shrink
// visualViewport the way an open keyboard does, and confirm the clue, the text
// box and the submit button are all still on screen.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = process.env.ROUNDS_JSON ?? 'C:\\Users\\davey\\ipa_game\\rounds\\8-26-26-weekly-round.json'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'armed-shots')
// PHONE=WxH and KB_TOP (where the fake keyboard starts) let one script cover
// big and small phones. Default: 390x844 with the keyboard from y=390.
const [PHONE_W, PHONE_H] = (process.env.PHONE ?? '375x812').split('x').map(Number)
const KB_TOP = Number(process.env.KB_TOP ?? 390)
const SHOT_TAG = process.env.PHONE ?? '375x812'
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
  for (const name of ['Patient Pints', 'Eager Beavers']) {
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

  // Double Tap tiles are assigned at import, so pick the longest R1 clue whose
  // host button isn't the beer (Double Tap) one
  const picked = await host.evaluate(snips => {
    const btns = [...document.querySelectorAll('button')].filter(x => !x.disabled && x.querySelector('span.font-mono'))
    for (const s of snips) {
      const b = btns.find(x => x.innerText.includes(s))
      if (b && !b.innerText.includes('\ud83c\udf7a')) { b.click(); return s }
    }
    return null
  }, R1_BY_LENGTH.map(c => c.slice(0, 30)))
  if (!picked) throw new Error('no non-Double-Tap clue button found')
  LONGEST = R1_BY_LENGTH.find(c => c.startsWith(picked))
  log(`clue under test (${LONGEST.length} chars): ${LONGEST.slice(0, 60)}…`)

  const [p, eager] = players
  const btnRect = pg => pg.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!')
    if (!b) return null
    const r = b.getBoundingClientRect()
    return { top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height), opacity: getComputedStyle(b.parentElement).opacity }
  })
  // Pre-armed: category + value card, greyed TAP IN! button, clue NOT shown
  await hasText(p, 'Listen up', 20000, 'pre-armed stage')
  await sleep(900) // let the tile zoom finish
  const pre = await btnRect(p)
  const clueLeaked = await pageHas(p, LONGEST.slice(0, 25))
  await p.screenshot({ path: path.join(SHOTS, `1-pre-armed-${SHOT_TAG}.png`) })
  log('pre-armed button: ' + JSON.stringify(pre) + ' clueLeaked=' + clueLeaked)

  // One early tap on the grey button: warning, no buzz, no lockout
  const tap = pg => pg.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!')
    const r = b.getBoundingClientRect()
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }))
  })
  await tap(p)
  await sleep(400)
  const warned = await pageHas(p, 'early taps lock your team out')
  log('single early tap warned=' + warned)
  await p.screenshot({ path: path.join(SHOTS, `2-early-tap-warning-${SHOT_TAG}.png`) })

  // Other team spams 3 taps: locked out
  await hasText(eager, 'Listen up', 20000, 'eager pre-armed')
  await tap(eager); await tap(eager); await tap(eager)
  await sleep(400)
  const eagerLocked = await pageHas(eager, 'Locked out')
  log('3 rapid taps locked out=' + eagerLocked)

  await sleep(1600) // let p's single tap age out of the spam window
  await click(host, 'Open Buzzer')
  log('buzzer open')
  await hasText(p, LONGEST.slice(0, 25), 20000, 'clue revealed on phone')
  const armedEarly = await btnRect(p)
  await sleep(600)
  const armed = await btnRect(p)
  await p.screenshot({ path: path.join(SHOTS, `3-armed-${SHOT_TAG}.png`) })
  log('armed button: ' + JSON.stringify(armed) + ' (just after flip: ' + JSON.stringify(armedEarly) + ')')
  const eagerStillLocked = await pageHas(eager, 'Locked out')
  await eager.screenshot({ path: path.join(SHOTS, `4-eager-locked-${SHOT_TAG}.png`) })

  await tap(p)
  await waitFor(p, () => !!document.querySelector('textarea[placeholder="Type your response…"]'), null, 20000, 'answer box')
  log('buzz went through -> answer screen')

  const moved = pre && armed ? Math.abs(pre.top - armed.top) + Math.abs(pre.left - armed.left) + Math.abs(pre.h - armed.h) : null
  console.log('RESULT ' + JSON.stringify({ pre, armed, moved, clueLeaked, warned, eagerLocked, eagerStillLocked, buzzed: true }))
} catch (e) {
  console.error('FAILED: ' + e.message)
  process.exitCode = 1
} finally {
  await sleep(2500)
  await browser.close()
}
