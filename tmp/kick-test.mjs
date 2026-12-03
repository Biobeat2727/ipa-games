// Focused check for the "kick team" feature (host lobby ✕ + in-game scoreboard ✕).
// Live backend. The kick_team DB function may not be applied yet: the real RPC
// path reports whichever way it goes, and the team_kicked broadcast handlers
// on the phones are exercised by publishing the event from here via Ably REST.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import Ably from 'ably'
import { createClient } from '@supabase/supabase-js'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const REPO = 'C:\\Users\\davey\\ipa_game'
const ROUNDS = process.env.ROUNDS_JSON ?? path.join(REPO, 'rounds', '9-2-26-weekly-round.json')
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'kick-shots')
const PROFILE_DIR = path.join(process.env.LOCALAPPDATA || DIR, 'tapped-in-smoke', 'chrome-profile')
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = {}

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

// The ✕ button whose title names the team
const kickButtonInfo = (page, teamName) => page.evaluate(n => {
  const b = [...document.querySelectorAll('button[title]')].find(x => x.title.includes(n))
    || [...document.querySelectorAll('button[title]')].find(x => x.title.startsWith('Remove') || x.title.includes('clue') || x.title.includes('over'))
  return b ? { found: true, disabled: b.disabled, title: b.title, text: b.innerText.trim() } : { found: false }
}, teamName)
const clickKick = (page, teamName) => page.evaluate(n => {
  const b = [...document.querySelectorAll('button[title]')].find(x => x.title.includes(n))
  if (!b || b.disabled) return false
  b.click(); return true
}, teamName)

async function currentRoomAndTeams() {
  const { data: rooms } = await supabase.from('rooms').select('id, status').neq('status', 'finished').order('created_at', { ascending: false }).limit(1)
  const room = rooms?.[0]
  const { data: teams } = await supabase.from('teams').select('id, name').eq('room_id', room.id)
  return { room, teams: teams ?? [] }
}
async function simulateKick(teamName) {
  const { room, teams } = await currentRoomAndTeams()
  const team = teams.find(t => t.name === teamName)
  if (!team) throw new Error('no team row for ' + teamName)
  await ably.channels.get('room:' + room.id).publish('team_kicked', { team_id: team.id, team_name: team.name })
  log('published team_kicked for ' + teamName)
}

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false, defaultViewport: null,
  userDataDir: PROFILE_DIR, args: ['--window-size=1400,900'], protocolTimeout: 180000,
})

async function newPlayer(browser, name) {
  const ctx = await browser.createBrowserContext()
  const p = await ctx.newPage()
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await p.goto(BASE + '/play', { waitUntil: 'domcontentloaded' })
  await hasText(p, 'How are you playing?', 30000, 'choose mode ' + name)
  await click(p, 'On my own')
  await setInput(p, 'input[placeholder="Your name"]', name)
  await click(p, "Let's Go")
  await waitFor(p, () => { const t = document.body.innerText.toLowerCase(); return t.includes("you're in") || t.includes('pick') }, null, 20000, 'joined ' + name)
  return p
}

try {
  const host = (await browser.pages())[0]
  await host.setViewport({ width: 1400, height: 900 })
  await host.goto(BASE + '/host', { waitUntil: 'domcontentloaded' })
  await waitFor(host, () => {
    const t = document.body.innerText.toLowerCase()
    return t.includes('create lobby') || t.includes('teams') || t.includes('scoreboard') || t.includes('sign in')
  }, null, 30000, 'host initial')
  if (await pageHas(host, 'Sign in') && !(await pageHas(host, 'Sign out'))) throw new Error('host profile is not signed in')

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

  const alpha = await newPlayer(browser, 'Alpha Team')
  const bravo = await newPlayer(browser, 'Bravo Team')
  const charlie = await newPlayer(browser, 'Charlie Team')
  await hasText(host, 'Charlie Team', 15000, 'host sees charlie')
  log('3 solo teams in the lobby')

  // ── Lobby ✕: confirm + cancel ─────────────────────────────
  results.lobbyButton = await kickButtonInfo(host, 'Charlie Team')
  await clickKick(host, 'Charlie Team'); await sleep(300)
  results.lobbyConfirmShown = await pageHas(host, 'Remove?')
  await shot(host, '01-lobby-confirm')
  await click(host, 'Cancel'); await sleep(300)
  results.lobbyConfirmCancelled = !(await pageHas(host, 'Remove?'))

  // ── Lobby ✕: real RPC path ────────────────────────────────
  await clickKick(host, 'Charlie Team'); await sleep(300)
  await click(host, 'Yes'); await sleep(2500)
  const lobbyErr = await pageHas(host, "Couldn't remove")
  const charlieGone = !(await pageHas(host, 'Charlie Team'))
  const charlieNotice = await pageHas(charlie, 'removed')
  results.lobbyRpc = lobbyErr ? 'rpc_error_shown' : charlieGone && charlieNotice ? 'kicked_for_real' : 'unexpected'
  results.lobbyRpcErrorText = await host.evaluate(() => (document.body.innerText.match(/Couldn't remove[^\n]*/) || [null])[0])
  await shot(host, '02-lobby-after-yes')
  await shot(charlie, '02b-charlie-after-lobby-kick')

  // ── Simulated team_kicked (broadcast path) in the lobby ───
  await simulateKick('Bravo Team'); await sleep(2000)
  results.lobbySimNoticeOnBravo = await pageHas(bravo, 'The host removed Bravo Team')
  results.lobbySimBravoOnChooseMode = await pageHas(bravo, 'How are you playing?')
  results.lobbySimAlphaUntouched = await pageHas(alpha, "You're in")
  await shot(bravo, '03-bravo-lobby-kick-notice')
  // Bravo rejoins under a new name — the notice must clear
  await click(bravo, 'On my own')
  await setInput(bravo, 'input[placeholder="Your name"]', 'Bravo Again')
  await click(bravo, "Let's Go")
  await hasText(bravo, "You're in", 20000, 'bravo rejoined')
  results.lobbySimBravoRejoined = true
  await hasText(host, 'Bravo Again', 15000, 'host sees bravo again')

  // ── Start the game ───────────────────────────────────────
  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game')
  await sleep(2500)
  if (await pageHas(host, 'Category Intros')) { await click(host, 'Skip intros'); await click(host, 'Skip'); await sleep(1500) }

  results.gameButtonIdle = await kickButtonInfo(host, 'Alpha Team')
  await clickKick(host, 'Alpha Team'); await sleep(300)
  results.gameConfirmShown = await pageHas(host, 'Remove from game?')
  await shot(host, '04-game-confirm')
  await click(host, 'Cancel'); await sleep(300)
  results.gameConfirmCancelled = !(await pageHas(host, 'Remove from game?'))

  // Pick a clue → button must grey out with the reason
  await host.evaluate(() => {
    const b = [...document.querySelectorAll('button')].filter(x => !x.disabled && x.querySelector('span.font-mono') && !x.innerText.includes('\ud83c\udf7a'))[0]
    b.click()
  })
  await sleep(1500)
  results.gameButtonDuringPreview = await kickButtonInfo(host, 'Alpha Team')
  await shot(host, '05-game-preview-disabled')
  for (const t of ['Abort', 'Undo Pick', 'Return to Board']) {
    if (await host.evaluate(x => [...document.querySelectorAll('button')].some(b => !b.disabled && b.innerText.trim().startsWith(x)), t)) { await click(host, t); break }
  }
  await sleep(1500)
  results.gameButtonAfterAbort = await kickButtonInfo(host, 'Alpha Team')

  // Real RPC path in-game
  await clickKick(host, 'Alpha Team'); await sleep(300)
  await click(host, 'Yes'); await sleep(2500)
  const gameErr = await host.evaluate(() => (document.body.innerText.match(/Couldn't remove[^\n]*/) || [null])[0])
  const alphaGone = !(await pageHas(host, 'Alpha Team'))
  results.gameRpc = gameErr ? 'rpc_error_shown' : alphaGone ? 'kicked_for_real' : 'unexpected'
  results.gameRpcErrorText = gameErr
  await shot(host, '06-game-after-yes')
  if (gameErr) { try { await click(host, 'Dismiss', 3000) } catch {} }

  // Simulated in-game broadcast: tell one still-present phone to leave
  const target = charlieGone ? 'Bravo Again' : 'Charlie Team'
  const targetPage = charlieGone ? bravo : charlie
  const stayer = alphaGone ? bravo : alpha
  await simulateKick(target); await sleep(2000)
  results.gameSimNotice = await pageHas(targetPage, 'The host removed ' + target)
  results.gameSimChooseMode = await pageHas(targetPage, 'How are you playing?')
  results.gameSimOtherStillPlaying = !(await pageHas(stayer, 'How are you playing?'))
  await shot(targetPage, '07-phone-kicked-in-game')
  await shot(stayer, '08-other-phone-still-in-game')

  console.log('RESULT ' + JSON.stringify(results, null, 2))
} catch (e) {
  console.error('FAILED: ' + e.message)
  console.log('PARTIAL ' + JSON.stringify(results, null, 2))
  process.exitCode = 1
} finally {
  await sleep(1500)
  await browser.close()
}
