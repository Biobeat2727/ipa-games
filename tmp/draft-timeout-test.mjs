// Focused check: a team types an answer but never taps Submit. When the answer
// timer runs out, the typed text must still reach the host's judging panel.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = process.env.ROUNDS_JSON ?? 'C:\\Users\\davey\\ipa_game\\rounds\\8-26-26-weekly-round.json'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'draft-shots')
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
  userDataDir: path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-draft-test', 'chrome-profile'),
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
  for (const name of ['Draft Crew', 'Bench Team']) {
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
  await click(host, 'Open Buzzer')
  log('buzzer open')

  const p = players[0]
  await waitFor(p, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'TAP IN!' && !b.hasAttribute('aria-disabled')), null, 30000, 'buzz button')
  await p.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 190, clientY: 600 }))
  })
  await waitFor(p, () => !!document.querySelector('textarea[placeholder="Type your response\u2026"]'), null, 30000, 'answer box')
  log('answer screen reached')
  await sleep(600)
  const DRAFT = 'Who is Half Typed'
  await setInput(p, ANSWER_BOX, DRAFT)
  log('typed draft, not submitting')
  await host.screenshot({ path: path.join(SHOTS, '0-host-before.png') })

  // 15s answer window; give it the full window plus realtime delivery
  await waitFor(p, () => !document.querySelector('textarea[placeholder="Type your response…"]'), null, 25000, 'answer box closes')
  const player = await p.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 300))
  log('player after timeout: ' + player)
  await sleep(2500)
  const playerSettled = await p.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 300))
  log('player settled: ' + playerSettled)
  await p.screenshot({ path: path.join(SHOTS, '1-player-after-timeout.png') })

  let hostSawDraft = false
  try { await hasText(host, DRAFT, 15000, 'draft on host'); hostSawDraft = true } catch {}
  const hostNoResponse = await pageHas(host, 'No response')
  await host.screenshot({ path: path.join(SHOTS, '2-host-after-timeout.png') })
  log(`host shows draft: ${hostSawDraft}, host shows "No response": ${hostNoResponse}`)

  console.log('RESULT ' + JSON.stringify({ hostSawDraft, hostNoResponse }))
  if (!hostSawDraft) process.exitCode = 1
} catch (e) {
  console.error('FAILED: ' + e.message)
  try { const h = (await browser.pages())[0]; console.error((await h.evaluate(() => document.body.innerText)).slice(0, 1500)) } catch {}
  process.exitCode = 1
} finally {
  await sleep(2500)
  await browser.close()
}
