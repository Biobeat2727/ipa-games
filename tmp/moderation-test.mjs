// Phase B host moderation, end to end on real screens: Remove (notice, can
// rejoin), Block (blocked screen, rejoin refused by the database), Unblock,
// Rename, Block team, and Remove/Block greyed out while a clue is in play.
//   ROUNDS_JSON=rounds/10-1-26-celeb.json node tmp/moderation-test.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = process.env.ROUNDS_JSON ?? 'C:\\Users\\davey\\ipa_game\\rounds\\8-26-26-weekly-round.json'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'moderation-shots')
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


  host.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') log('HOST console: ' + m.text().slice(0, 300)) })
  host.on('pageerror', e => log('HOST pageerror: ' + e.message))
  const results = []
  const check = (name, ok, detail = '') => { results.push({ name, ok }); log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  — ' + detail : ''}`) }
  const soft = async (p, t, ms = 15000) => { try { await hasText(p, t, ms); return true } catch { return false } }

  async function newPhone() {
    const ctx = await browser.createBrowserContext()
    const p = await ctx.newPage()
    await p.setViewport({ width: 375, height: 812, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
    await hasText(p, 'How are you playing?', 30000, 'choose mode')
    return p
  }
  async function soloJoin(p, name) {
    await click(p, 'On my own')
    await setInput(p, 'input[placeholder="Your name"]', name)
    await click(p, "Let's Go")
  }
  async function joinSolo(name) {
    const p = await newPhone()
    await soloJoin(p, name)
    await hasText(p, "You're in", 20000, 'joined ' + name)
    return p
  }
  // Exact-label button click on the host (avoids "Block" matching "Block team")
  async function hostExact(label, timeout = 15000) {
    await waitFor(host, t => [...document.querySelectorAll('button')].some(b => !b.disabled && b.innerText.trim() === t), label, timeout, 'host button ' + label)
    await host.evaluate(t => [...document.querySelectorAll('button')].find(b => !b.disabled && b.innerText.trim() === t).click(), label)
  }
  async function openPanel(teamName) {
    await waitFor(host, n => [...document.querySelectorAll('button')].some(b => b.innerText.trim().startsWith(n + ' ') || b.innerText.trim() === n), teamName, 15000, 'team ' + teamName)
    await host.evaluate(n => [...document.querySelectorAll('button')].find(b => b.innerText.trim().startsWith(n + ' ') || b.innerText.trim() === n).click(), teamName)
    await waitFor(host, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'Block team'), null, 10000, 'panel open')
  }

  const remy  = await joinSolo('Remy')
  const blake = await joinSolo('Blake')
  const tessa = await joinSolo('Tessa')
  const nina  = await joinSolo('Nina')
  await hasText(host, 'Nina', 15000, 'host sees players')
  log('phones joined')

  // ── Remove: notice, then free to rejoin ──
  await openPanel('Remy')
  await waitFor(host, () => document.body.innerText.includes('Remy'), null, 8000, 'roster shows Remy')
  await hostExact('Remove'); await hostExact('Yes')
  await sleep(1500)
  await host.screenshot({ path: path.join(SHOTS, 'host-after-remove.png') })
  check('Remove: phone told it was removed', await soft(remy, 'The host removed you from Remy'))
  await soloJoin(remy, 'Remy Again')
  check('Remove: removed phone can rejoin', await soft(remy, "You're in", 20000))

  // ── Block: blocked screen, rejoin refused, Unblock lets them back ──
  await openPanel('Blake')
  await hostExact('Block'); await hostExact('Yes')
  check('Block: phone shows the blocked screen', await soft(blake, "You've been removed from this game"))
  await blake.screenshot({ path: path.join(SHOTS, 'blocked-phone.png') })
  await click(blake, 'The host let me back in')
  await soloJoin(blake, 'Blake Two')
  check('Block: database refuses the rejoin', await soft(blake, "You've been removed from this game", 20000))
  check('Block: host Blocked list shows Blake', await soft(host, 'Blocked (', 10000) && await pageHas(host, 'was on Blake'))
  await host.screenshot({ path: path.join(SHOTS, 'host-lobby-blocked.png') })
  await hostExact('Unblock')
  check('Unblock: phone leaves the blocked screen', await soft(blake, 'How are you playing?', 15000))
  await soloJoin(blake, 'Blake Three')
  check('Unblock: phone can join again', await soft(blake, "You're in", 20000))

  // ── Rename ──
  await openPanel('Nina')
  await setInput(host, 'input[aria-label="New name for Nina"]', 'Nina Renamed')
  await hostExact('Rename')
  check('Rename: phone shows the new team name', await soft(nina, 'Nina Renamed', 15000))
  check('Rename: host list shows the new name', await soft(host, 'Nina Renamed', 10000))

  // ── Block team ──
  await openPanel('Tessa')
  await hostExact('Block team'); await hostExact('Yes')
  check('Block team: phone shows the blocked screen', await soft(tessa, "You've been removed from this game"))
  await sleep(1500)
  check('Block team: team gone from host list', !(await host.evaluate(() => [...document.querySelectorAll('button')].some(b => b.innerText.trim().startsWith('Tessa ')))))

  // ── In game: Remove/Block greyed while a clue is in play ──
  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game screen')
  await sleep(2000)
  if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip'); await sleep(1500) }
  await host.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => !x.disabled && x.querySelector('span.font-mono') && !x.innerText.includes('🍺'))
    b.click()
  })
  await sleep(1500)
  await host.evaluate(() => [...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Nina Renamed').click())
  await sleep(1000)
  const greyed = await host.evaluate(() => {
    const btns = [...document.querySelectorAll('button')]
    const pick = t => btns.filter(b => b.innerText.trim() === t)
    return [...pick('Remove'), ...pick('Block'), ...pick('Block team')].every(b => b.disabled) && pick('Block team').length > 0
  })
  check('In game: Remove/Block greyed out while a clue is in play', greyed)
  await host.screenshot({ path: path.join(SHOTS, 'host-game-panel-clue-live.png') })

  const failed = results.filter(r => !r.ok)
  console.log(`RESULT ${results.length - failed.length}/${results.length} passed`)
  if (failed.length) process.exitCode = 1
} catch (e) {
  console.error('FAILED: ' + e.message)
  process.exitCode = 1
} finally {
  await sleep(1500)
  await browser.close()
}
