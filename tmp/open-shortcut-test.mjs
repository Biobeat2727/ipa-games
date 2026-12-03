// Open Buzzer keyboard shortcut (Space / PageDown / Enter). Built from buzz-position-test.mjs.
// Queue-position accuracy (original header): N solo phones tap TAP IN! at the same instant on
// several clues; every phone submits an answer and the "You're Nth in the queue"
// it shows must match its row in the host's Buzz Queue. Guards the
// serialize_buzz_queue.sql fix (phones were all told "1st").
// Live backend, signed-in host profile, dev server on 4173.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = process.env.ROUNDS_JSON ?? 'C:\\Users\\davey\\ipa_game\\rounds\\10-1-26-celeb.json'
const N = 2
const CLUES = Number(process.env.CLUES ?? 6)
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'open-shortcut-shots')
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet',
  'Kilo', 'Lima', 'Mike', 'November', 'Oscar'].map(n => 'Q ' + n)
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
  executablePath: CHROME, headless: false, defaultViewport: null,
  userDataDir: path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile'),
  args: ['--window-size=1400,900'], protocolTimeout: 180000,
})

const results = []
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
    await hasText(host, 'R1:', 30000, 'content summary')
  }
  log('lobby ready')

  const players = []
  for (let i = 0; i < N; i++) {
    const ctx = await browser.createBrowserContext()
    const p = await ctx.newPage()
    await p.setViewport({ width: 375, height: 812, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
    await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
    await hasText(p, 'How are you playing?', 30000, `phone ${i} choose mode`)
    await click(p, 'On my own')
    await setInput(p, 'input[placeholder="Your name"]', NAMES[i])
    await click(p, "Let's Go")
    await hasText(p, "You're in", 20000, `phone ${i} lobby`)
    players.push(p)
  }
  log(`${N} phones joined`)

  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game screen')
  await sleep(2000)
  if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip'); await sleep(1500) }

  const currentRoundButtonsSrc = `(() => {
    const heading = [...document.querySelectorAll('p')].find(p => p.innerText.toLowerCase().includes('now playing'))
    const scope = heading ? heading.parentElement : document
    return [...scope.querySelectorAll('button')]
      .filter(b => !b.disabled && b.querySelector('span.font-mono') && !b.innerText.includes('\u{1F37A}'))
  })()`


  const checks = []
  const check = (name, ok) => { checks.push({ name, ok }); log((ok ? 'PASS ' : 'FAIL ') + name) }
  const inPreview = () => host.evaluate(() => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'Open Buzzer'))
  const phoneArmed = p => waitFor(p, () => {
    const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))
    return !!b && !document.body.innerText.includes('Buzz window closed')
  }, null, 15000, 'phone armed').then(() => true, () => false)

  // Space on the board with nothing picked: no clue opens, host stays on the board
  await host.keyboard.press('Space'); await sleep(1500)
  check('Space on the board does nothing', !(await inPreview()) && !(await pageHas(host, 'Buzz Queue')))

  async function closeClue() {
    await Promise.all(players.map(async p => {
      const b = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!'); if (!b) return false; const r = b.getBoundingClientRect(); b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + 5, clientY: r.top + 5 })); return true })
      if (b) { await waitFor(p, s => !!document.querySelector(s), ANSWER_BOX, 15000, 'answer box'); await setInput(p, ANSWER_BOX, 'x'); await click(p, 'Submit') }
    }))
    await click(host, 'Judge', 30000); await sleep(500); await click(host, '✓ Correct'); await sleep(2500)
  }

  for (const key of ['Space', 'PageDown', 'Enter']) {
    await host.evaluate(src => eval(src)[0].click(), currentRoundButtonsSrc)
    await waitFor(host, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'Open Buzzer'), null, 15000, 'preview')
    await sleep(600)
    await host.keyboard.press(key); await host.keyboard.press(key) // double press must open once, cleanly
    await sleep(800)
    const opened = !(await inPreview()) && await pageHas(host, 'Buzz Queue')
    const armed = await phoneArmed(players[0])
    check(`${key} opens the buzzer (host live, phone armed)`, opened && armed)
    if (key === 'Space') await host.screenshot({ path: path.join(SHOTS, 'host-after-space.png') })
    await closeClue()
  }

  // Typing in a field must not open the buzzer: preview a clue, focus the wager-free
  // score edit is not on this screen, so use a temporary input injected into the page
  await host.evaluate(src => eval(src)[0].click(), currentRoundButtonsSrc)
  await waitFor(host, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'Open Buzzer'), null, 15000, 'preview 4')
  await host.evaluate(() => { const i = document.createElement('input'); i.id = 'kb-probe'; document.body.appendChild(i); i.focus() })
  await host.keyboard.press('Space'); await host.keyboard.press('Enter'); await sleep(1200)
  check('Space/Enter while typing in a field does not open', await inPreview())
  await host.evaluate(() => document.getElementById('kb-probe')?.remove())
  await click(host, 'Undo Pick'); await sleep(1500)

  const failed = checks.filter(c => !c.ok).length
  console.log('RESULT ' + JSON.stringify({ passed: checks.length - failed, failed }))
  if (failed) process.exitCode = 1
} catch (e) {
  console.error('FAILED: ' + e.message)
  process.exitCode = 1
} finally {
  await sleep(1500)
  await browser.close()
}
