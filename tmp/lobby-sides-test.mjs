// Projector lobby: team names alternate left/right of the QR and never spill
// off-screen. Creates a fresh lobby, joins N solo teams (some long names) and
// screenshots the projector at several sizes as teams arrive.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const DIR = path.dirname(fileURLToPath(import.meta.url))
const PROFILE_DIR = path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile')
const SHOTS = path.join(DIR, 'lobby-sides-shots')
const N = Number(process.env.TEAMS ?? 24)

const NAMES = [
  'Barley Legal', 'Hop Scholars', 'Quizzed on the Rocks', 'Pint Sized Brains',
  'Ale Mary', 'Stout Hearted', 'The Lagerheads', 'Wheat a Minute',
  'Hoptimists', 'Last Call Legends', 'Foam Rangers', 'Malt Disney',
  'Brewed Awakening', 'The Yeast Ends', 'Dry Hop Divas', 'Les Quizerables',
  'Trivia Newton John And The Extremely Long Team Name', 'Tap Dancers', 'Kegstand Kings', 'Q',
  'Sudsy Sleuths', 'Cask of Amontillado', 'IPA Freely', 'Hazy Daze', 'Draft Pick', 'Growler Gang',
]

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(page, fn, arg, timeout = 15000, label = '') {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn, arg)) return true } catch { /* nav race */ }
    await sleep(250)
  }
  throw new Error(`timeout waiting for ${label || arg} on ${page.url()}`)
}
const hasText = (page, text, timeout, label) =>
  waitFor(page, t => document.body && document.body.innerText.toLowerCase().includes(t.toLowerCase()), text, timeout, label || `text "${text}"`)
const pageHas = (page, text) => page.evaluate(t => document.body.innerText.toLowerCase().includes(t.toLowerCase()), text)
async function clickButton(page, text, timeout = 15000) {
  await waitFor(page, t => [...document.querySelectorAll('button')].some(x => !x.disabled && x.innerText.trim().startsWith(t)), text, timeout, `button "${text}"`)
  await page.evaluate(t => [...document.querySelectorAll('button')].find(x => !x.disabled && x.innerText.trim().startsWith(t)).click(), text)
}
async function setInput(page, selector, value) {
  await waitFor(page, s => !!document.querySelector(s), selector, 15000, selector)
  await page.evaluate(({ s, v }) => {
    const el = document.querySelector(s)
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, { s: selector, v: value })
}

// Every chip must sit fully inside the viewport and clear of the QR card
async function checkFit(page, label) {
  const r = await page.evaluate(() => {
    const vw = innerWidth, vh = innerHeight
    const qr = document.querySelector('img[alt="Scan to join"]')?.closest('.glass-card')?.getBoundingClientRect()
    const chips = [...document.querySelectorAll('.glass-card')].filter(el => el.querySelector('p.truncate'))
    const bad = []
    for (const c of chips) {
      const b = c.getBoundingClientRect()
      if (b.top < 0 || b.bottom > vh || b.left < 0 || b.right > vw) bad.push(`${c.innerText} off-screen`)
      if (qr && b.right > qr.left && b.left < qr.right && b.bottom > qr.top && b.top < qr.bottom) bad.push(`${c.innerText} overlaps QR`)
    }
    return { chips: chips.length, bad, scroll: document.documentElement.scrollHeight > vh }
  })
  log(`${label}: ${r.chips} chips, ${r.bad.length ? 'PROBLEMS ' + r.bad.join('; ') : 'all in view'}${r.scroll ? ', PAGE SCROLLS' : ''}`)
  return r.bad.length === 0 && !r.scroll
}

const SIZES = [[1920, 1080], [1280, 720], [1024, 768]]
async function shootAll(page, tag) {
  let ok = true
  for (const [w, h] of SIZES) {
    await page.setViewport({ width: w, height: h })
    await sleep(900)
    ok = (await checkFit(page, `${tag} @${w}x${h}`)) && ok
    await page.screenshot({ path: path.join(SHOTS, `${tag}-${w}x${h}.png`) })
  }
  return ok
}

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false, defaultViewport: null, userDataDir: PROFILE_DIR,
  args: ['--window-size=1500,950'], protocolTimeout: 180_000,
})
let allOk = true
try {
  fs.mkdirSync(SHOTS, { recursive: true })
  const host = (await browser.pages())[0] ?? await browser.newPage()
  await host.setViewport({ width: 1440, height: 900 })
  await host.goto(`${BASE}/host`, { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => /host sign in|create lobby|teams|scoreboard/.test(document.body.innerText.toLowerCase()), null, 30000, 'host screen')
  if (await pageHas(host, 'Host sign in')) {
    log('### ACTION NEEDED: sign in as host in the Chrome window (8 min)…')
    await waitFor(host, () => !document.body.innerText.toLowerCase().includes('host sign in'), null, 8 * 60_000, 'sign-in')
  }
  await sleep(1500)
  if (await pageHas(host, 'Scoreboard')) {
    await clickButton(host, 'New Game'); await clickButton(host, 'Yes'); await sleep(4000)
    await waitFor(host, () => /create lobby|teams/.test(document.body.innerText.toLowerCase()), null, 30000, 'after reset')
  }
  if (await host.evaluate(() => [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'New Game') && document.body.innerText.toLowerCase().includes('teams'))) {
    await clickButton(host, 'New Game'); await sleep(1000)
  }
  if (await pageHas(host, 'Create Lobby')) await clickButton(host, 'Create Lobby')
  await hasText(host, 'Teams', 20000, 'lobby')
  log('Lobby created.')

  const projector = await browser.newPage()
  await projector.setViewport({ width: 1920, height: 1080 })
  await projector.goto(`${BASE}/projector`, { waitUntil: 'domcontentloaded' })
  await hasText(projector, 'scan to join', 30000, 'projector lobby')
  allOk = (await shootAll(projector, '00-teams')) && allOk

  const makeContext = () => browser.createBrowserContext ? browser.createBrowserContext() : browser.createIncognitoBrowserContext()
  const checkpoints = new Set([3, 8, 16, N])
  for (let i = 0; i < N; i++) {
    const ctx = await makeContext()
    const p = await ctx.newPage()
    await p.setViewport({ width: 375, height: 812, isMobile: true, hasTouch: true })
    await p.goto(`${BASE}/play`, { waitUntil: 'domcontentloaded' })
    await hasText(p, 'How are you playing?', 30000, `player ${i}`)
    await clickButton(p, 'On my own')
    await setInput(p, 'input[placeholder="Your name"]', NAMES[i % NAMES.length].slice(0, 40))
    await clickButton(p, "Let's Go")
    await hasText(p, "You're in", 20000, `player ${i} lobby`)
    await ctx.close()
    log(`joined [${i}] ${NAMES[i]}`)
    if (checkpoints.has(i + 1)) {
      await projector.setViewport({ width: 1920, height: 1080 })
      try {
        await waitFor(projector, n => [...document.querySelectorAll('.glass-card')].filter(el => el.querySelector('p.truncate')).length >= n, i + 1, 20000, `${i + 1} chips`)
      } catch (e) {
        log(`⚠ ${e.message}; projector text:\n${await projector.evaluate(() => document.body.innerText)}`)
        await projector.screenshot({ path: path.join(SHOTS, `zz-timeout-${i + 1}.png`) })
        allOk = false
      }
      allOk = (await shootAll(projector, `${String(i + 1).padStart(2, '0')}-teams`)) && allOk
    }
  }
} finally {
  await browser.close()
}
log(allOk ? 'PASS' : 'FAIL')
process.exit(allOk ? 0 : 1)
