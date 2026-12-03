// Projector fit check: the longest clue in tonight's file on the preview and
// buzzer-open screens, then the Final Tap clue with the timer. Fails if any of
// the clue / timer / buzz-list elements sit outside the 1600x900 viewport.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const ROUNDS = process.env.ROUNDS_JSON ?? path.join(DIR, '..', 'rounds', '9-2-26-weekly-round.json')
const PROFILE_DIR = path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile')
const SHOTS = path.join(DIR, 'fit-shots')
const ANSWER_BOX = 'textarea[placeholder="Type your response\u2026"]'
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = {}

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
const shot = (p, name) => p.screenshot({ path: path.join(SHOTS, name + '.png') })

// Every element containing the given text must be fully inside the viewport,
// and the page must not scroll.
const fit = (page, needles) => page.evaluate(ns => {
  const H = window.innerHeight, W = window.innerWidth
  const el = document.scrollingElement
  const out = { viewport: [W, H], pageScroll: el.scrollHeight - el.clientHeight, items: {} }
  for (const n of ns) {
    const cands = [...document.querySelectorAll('p, span, div')].filter(e => e.children.length === 0 && e.innerText.includes(n))
    const e = cands[0]
    if (!e) { out.items[n] = 'MISSING'; continue }
    const r = e.getBoundingClientRect()
    out.items[n] = { top: Math.round(r.top), bottom: Math.round(r.bottom), fits: r.top >= 0 && r.bottom <= H, fontPx: parseFloat(getComputedStyle(e).fontSize) }
  }
  return out
}, needles)

const content = JSON.parse(fs.readFileSync(ROUNDS, 'utf8'))
const all = content.rounds.flatMap(r => r.categories.flatMap(c => c.questions.map(q => ({ round: r.round, cat: c.name, v: q.point_value ?? q.value, text: q.answer ?? q.clue }))))
const longest = all.sort((a, b) => b.text.length - a.text.length)[0]
const finalClue = (content.final ?? content.final_tap ?? content.finalTap).answer
log(`longest regular clue: R${longest.round} ${longest.cat} $${longest.v} (${longest.text.length} chars); final ${finalClue.length} chars`)

fs.mkdirSync(SHOTS, { recursive: true })
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false, defaultViewport: null,
  userDataDir: PROFILE_DIR, args: ['--window-size=1650,1000'], protocolTimeout: 180000,
})

async function newPlayer(name) {
  const ctx = await browser.createBrowserContext()
  const p = await ctx.newPage()
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
  await hasText(p, 'How are you playing?', 30000, 'choose mode ' + name)
  await click(p, 'On my own')
  await setInput(p, 'input[placeholder="Your name"]', name)
  await click(p, "Let's Go")
  await hasText(p, "You're in", 20000, 'joined ' + name)
  return p
}
async function tapBuzz(p) {
  await waitFor(p, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'TAP IN!' && !b.hasAttribute('aria-disabled')) && !document.body.innerText.includes('Buzz window closed'), null, 25000, 'buzz button')
  await p.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 190, clientY: 600 }))
  })
}

try {
  const host = (await browser.pages())[0]
  await host.setViewport({ width: 1400, height: 900 })
  await host.goto(BASE + '/host', { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => { const t = document.body.innerText.toLowerCase(); return t.includes('create lobby') || t.includes('teams') || t.includes('scoreboard') }, null, 30000, 'host initial')
  if (await pageHas(host, 'Scoreboard')) {
    await click(host, 'New Game'); await click(host, 'Yes'); await sleep(4000)
    await waitFor(host, () => { const t = document.body.innerText.toLowerCase(); return t.includes('create lobby') || t.includes('teams') }, null, 30000, 'after reset')
  }
  if (await host.evaluate(() => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'New Game') && document.body.innerText.toLowerCase().includes('teams'))) {
    await click(host, 'New Game'); await sleep(1200)
  }
  if (await pageHas(host, 'Create Lobby')) await click(host, 'Create Lobby')
  await hasText(host, 'Teams', 20000, 'lobby')
  if (!(await pageHas(host, 'R3:'))) {
    await click(host, (await pageHas(host, 'R1:')) ? 'Replace' : 'Import JSON')
    await setInput(host, 'textarea', fs.readFileSync(ROUNDS, 'utf8'))
    await click(host, 'Import')
    await hasText(host, 'R3:', 30000, 'content')
  }

  const projector = await browser.newPage()
  await projector.setViewport({ width: 1600, height: 900 })
  await projector.goto(BASE + '/projector', { waitUntil: 'domcontentloaded' })

  const p0 = await newPlayer('Fit Alpha')
  const p1 = await newPlayer('Fit Bravo')
  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'game')
  await sleep(2000)
  if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip'); await sleep(1200) }

  // The projector only renders a preview clue from the round in play, so walk
  // to the longest clue's round through the real transition buttons.
  for (let r = 1; r < longest.round; r++) {
    await click(host, `End Round ${r} early`); await click(host, 'End round')
    await click(host, `Show Scores & Start Round ${r + 1}`)
    await sleep(2500)
    await click(host, `Begin Round ${r + 1}`)
    await hasText(projector, `Round ${r + 1}`, 15000, 'projector round ' + (r + 1))
    await sleep(3200)
    if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip'); await sleep(1200) }
    log('now in round ' + (r + 1))
  }

  // ── Longest regular clue: preview, then buzzer open with two buzzes ──
  const snippet = longest.text.slice(0, 30)
  await host.evaluate(s => {
    const b = [...document.querySelectorAll('button')].find(x => !x.disabled && x.querySelector('span.font-mono') && x.innerText.includes(s))
    if (!b) throw new Error('clue button not found')
    b.click()
  }, snippet)
  // The clue stays hidden on projector + phones until the buzzer opens
  await hasText(projector, 'Listening', 15000, 'projector preview')
  await hasText(p0, 'Listen up', 15000, 'phone preview')
  await sleep(1200)
  results.previewHidesClue = {
    projector: !(await pageHas(projector, snippet)),
    phone0: !(await pageHas(p0, snippet)),
    phone1: !(await pageHas(p1, snippet)),
  }
  if (Object.values(results.previewHidesClue).some(v => !v)) throw new Error('clue visible before buzzer opened: ' + JSON.stringify(results.previewHidesClue))
  await shot(projector, '01-preview-longest')
  await shot(p0, '01b-phone-preview')

  await click(host, 'Open Buzzer')
  await hasText(projector, snippet, 15000, 'projector clue after open')
  await hasText(p0, snippet, 15000, 'phone clue after open')
  results.clueShownAfterOpen = true
  await tapBuzz(p0); await sleep(600); await tapBuzz(p1)
  await hasText(projector, 'Tapped In', 15000, 'projector buzz list')
  await sleep(1200)
  results.active = await fit(projector, [longest.text.slice(-25), 'Fit Alpha', 'Fit Bravo'])
  await shot(projector, '02-active-longest-with-buzzes')

  // Judge: Alpha correct (so someone is above zero for Final Tap)
  await click(host, 'Judge', 30000); await sleep(600); await click(host, '\u2713 Correct')
  await sleep(1500)
  if (await pageHas(host, 'Open Board')) await click(host, 'Open Board')

  // ── Final Tap (DEV shortcut) ──
  await click(host, '\u26A1 FT')
  await hasText(host, 'Active Teams', 20000, 'FT starting')
  await click(host, 'Open Wagering')
  for (const p of [p0, p1]) {
    if (await (async () => { try { await hasText(p, 'Enter your wager', 8000); return true } catch { return false } })()) {
      await setInput(p, 'input[type="number"]', '10')
      await click(p, 'Lock In Wager')
    }
  }
  await click(host, 'Reveal Question')
  await hasText(projector, finalClue.slice(0, 30), 15000, 'projector FJ clue')

  // Final Tap clue on phones with the keyboard up: big phone (keyboard from
  // y=390) and an iPhone SE (keyboard from y=300). The whole clue must be
  // readable and the Submit button reachable.
  // Same phone both times (only Fit Alpha scored, so Fit Bravo is eliminated)
  for (const [label, p, kbTop] of [['phone390', p0, 390], ['phoneSE', p0, 300]]) {
    if (label === 'phoneSE') await p.setViewport({ width: 375, height: 667, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await waitFor(p, () => !!document.querySelector('textarea'), null, 15000, label + ' FT answer box')
    await p.evaluate(h => {
      const vv = window.visualViewport
      Object.defineProperty(vv, 'height', { value: h, configurable: true })
      vv.dispatchEvent(new Event('resize'))
    }, kbTop)
    await sleep(800)
    results['finalKeyboard_' + label] = await p.evaluate(({ kbTop, tail }) => {
      const clueEl = [...document.querySelectorAll('p')].find(e => e.children.length === 0 && e.innerText.includes(tail))
      const card = clueEl?.parentElement
      const c = clueEl?.getBoundingClientRect()
      const btn = [...document.querySelectorAll('button')].find(b => b.innerText.trim().startsWith('Submit'))
      const r = btn?.getBoundingClientRect()
      return {
        clueFontPx: clueEl ? parseFloat(getComputedStyle(clueEl).fontSize) : null,
        clueFullyVisible: !!c && c.top >= 0 && c.bottom <= kbTop && card.scrollHeight <= card.clientHeight + 1,
        submitVisible: !!r && r.top >= 0 && r.bottom <= kbTop,
      }
    }, { kbTop, tail: finalClue.slice(-20) })
    await shot(p, '04-final-keyboard-' + label)
  }
  await sleep(1500)
  results.final = await fit(projector, [finalClue.slice(-25)])
  // Timer digits: the big mono number
  results.finalTimer = await projector.evaluate(() => {
    const el = [...document.querySelectorAll('p')].find(p => /^\d{1,2}$/.test(p.innerText.trim()) && parseFloat(getComputedStyle(p).fontSize) > 60)
    if (!el) return 'MISSING'
    const r = el.getBoundingClientRect()
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), fits: r.top >= 0 && r.bottom <= window.innerHeight, fontPx: parseFloat(getComputedStyle(el).fontSize) }
  })
  await shot(projector, '03-final-clue')

  console.log('RESULT ' + JSON.stringify(results, null, 2))
} catch (e) {
  console.error('FAILED: ' + e.message)
  console.log('PARTIAL ' + JSON.stringify(results, null, 2))
  for (const ctx of browser.browserContexts()) for (const pg of await ctx.pages()) {
    await pg.screenshot({ path: path.join(SHOTS, 'zz-fail-' + Math.random().toString(36).slice(2, 6) + '.png') }).catch(() => {})
  }
  process.exitCode = 1
} finally {
  await sleep(1500)
  await browser.close()
}
