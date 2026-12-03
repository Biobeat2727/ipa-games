// Focused check: when EVERY team answers wrong, the pick must stay with the
// team that chose the clue instead of dropping to nobody.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = process.env.ROUNDS_JSON ?? 'C:\\Users\\davey\\ipa_game\\rounds\\8-26-26-weekly-round.json'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const ANSWER_BOX = 'textarea[placeholder="Type your response\u2026"]'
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

// Which team the host scoreboard currently marks as picking
const pickingTeam = host => host.evaluate(() => {
  const badge = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'picking')
  if (!badge) return null
  const row = badge.closest('li') || badge.parentElement?.parentElement
  const nameEl = row?.querySelector('span')
  return nameEl ? nameEl.innerText.trim() : 'UNKNOWN'
})

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false, defaultViewport: null,
  userDataDir: path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile'),
  args: ['--window-size=1400,900'], protocolTimeout: 180000,
})

try {
  const host = (await browser.pages())[0]
  await host.setViewport({ width: 1400, height: 900 })
  await host.goto(BASE + '/host', { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => {
    const t = document.body.innerText.toLowerCase()
    return t.includes('create lobby') || t.includes('teams') || t.includes('scoreboard')
  }, null, 30000, 'host initial')

  if (await pageHas(host, 'Scoreboard')) {
    await click(host, 'New Game'); await click(host, 'Yes'); await sleep(4000)
    await waitFor(host, () => {
      const t = document.body.innerText.toLowerCase()
      return t.includes('create lobby') || t.includes('teams')
    }, null, 30000, 'after reset')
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

  const names = ['Alpha Team', 'Bravo Team']
  const players = []
  for (const name of names) {
    const ctx = await browser.createBrowserContext()
    const p = await ctx.newPage()
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
    await hasText(p, 'How are you playing?', 30000, 'choose mode')
    await click(p, 'On my own')
    await setInput(p, 'input[placeholder="Your name"]', name)
    await click(p, "Let's Go")
    await hasText(p, "You're in", 20000, 'player lobby')
    players.push(p)
  }
  log('2 teams joined')

  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game')
  await sleep(2000)
  if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip'); await sleep(1500) }

  const turnBefore = await pickingTeam(host)
  log('picking BEFORE the clue: ' + turnBefore)

  await host.evaluate(() => {
    const b = [...document.querySelectorAll('button')].filter(x => !x.disabled && x.querySelector('span.font-mono') && !x.innerText.includes('\ud83c\udf7a'))[0]
    b.click()
  })
  await click(host, 'Open Buzzer')
  log('buzzer open')

  // Both teams buzz and answer, both get judged wrong
  for (let i = 0; i < players.length; i++) {
    const p = players[i]
    await waitFor(p, () => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'TAP IN!' && !b.hasAttribute('aria-disabled')), null, 30000, 'buzz button p' + i)
    await p.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === 'TAP IN!' && !x.hasAttribute('aria-disabled'))
      b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 190, clientY: 600 }))
    })
    await sleep(700)
  }
  log('both teams buzzed')

  for (let i = 0; i < players.length; i++) {
    const p = players[i]
    try {
      await waitFor(p, s => !!document.querySelector(s), ANSWER_BOX, 25000, 'answer box p' + i)
      await setInput(p, ANSWER_BOX, 'What is a wrong answer?')
      await click(p, 'Submit Response')
    } catch { log('player ' + i + ' had no answer window (already expired)') }
    await click(host, 'Judge', 30000)
    await sleep(600)
    await click(host, '\u2717 Wrong')
    log('judged team ' + i + ' WRONG')
    await sleep(1500)
  }

  await sleep(2500)
  const turnAfter = await pickingTeam(host)
  log('picking AFTER everyone missed: ' + turnAfter)

  // Host reads the answer aloud, then reopens the board
  await click(host, 'Open Board', 20000)
  log('host reopened the board')
  await sleep(3000)

  const playerSeesPick = await Promise.all(players.map(p => pageHas(p, 'Your pick')))
  const playerText = await Promise.all(players.map(p => p.evaluate(() => document.body.innerText.replace(/s+/g, ' ').slice(0, 90))))
  log('player screens: ' + JSON.stringify(playerText))
  console.log('RESULT ' + JSON.stringify({
    turnBefore, turnAfter,
    retained: turnAfter !== null && turnAfter === turnBefore,
    playerSeesPick,
  }))
} catch (e) {
  console.error('FAILED: ' + e.message)
  process.exitCode = 1
} finally {
  await sleep(2000)
  await browser.close()
}
