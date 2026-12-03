// Empty teams removed at Start Game + host confirm prompts on skip actions.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import Ably from 'ably'
import { createClient } from '@supabase/supabase-js'
import { randomBytes, randomUUID } from 'node:crypto'

const BASE = 'http://localhost:4173'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const REPO = 'C:\\Users\\davey\\ipa_game'
const ROUNDS = process.env.ROUNDS_JSON ?? path.join(REPO, 'rounds', '10-1-26-celeb.json')
const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'start-confirm-shots')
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
  {
    const { data } = await supabase.from('rooms').select('id, code').neq('status', 'finished').order('created_at', { ascending: false }).limit(1)
    roomId = data[0].id
    log('room', data[0].code)
  }
  const projector = await browser.newPage()
  await projector.setViewport({ width: 1600, height: 900 })
  await projector.goto(BASE + '/projector', { waitUntil: 'domcontentloaded' })

  // ══ 1. Empty teams at Start Game ══
  const a = await joinSolo('Start Alpha')
  const b = await joinSolo('Start Bravo')
  const quitter = await joinSolo('Quick Quitter')
  // An empty team created seconds before Start (well inside the 30s sweep grace)
  // (phones can't write tables directly any more: create through create_team, then leave)
  {
    const key = { p_device_id: randomUUID(), p_device_secret: randomBytes(32).toString('hex') }, ghostId = randomUUID()
    const { error } = await supabase.rpc('create_team', { p_room_id: roomId, p_team_id: ghostId, p_name: 'Ghost Team', p_nickname: null, ...key })
    if (error) throw error
    await supabase.rpc('leave_team', { p_team_id: ghostId, ...key })
  }
  await click(quitter, 'Leave Team')
  await hasText(quitter, 'How are you playing?', 15000, 'quitter left')
  await hasText(host, 'Ghost Team', 10000, 'host sees ghost team')
  check('1  both empty teams still listed just before Start (inside grace)', await pageHas(host, 'Ghost Team') && await pageHas(host, 'Quick Quitter'))
  await click(host, 'Start Game')
  await hasText(host, 'Scoreboard', 20000, 'host game')
  await sleep(2000)
  check('1  Ghost Team removed at Start (DB)', !(await teamRow('Ghost Team')))
  check('1  Quick Quitter removed at Start (DB)', !(await teamRow('Quick Quitter')))
  check('1  real teams kept', !!(await teamRow('Start Alpha')) && !!(await teamRow('Start Bravo')))
  check('1  host scoreboard has no empty teams', !(await pageHas(host, 'Ghost Team')) && !(await pageHas(host, 'Quick Quitter')))
  check('1  projector has no empty teams', !(await pageHas(projector, 'Ghost Team')) && !(await pageHas(projector, 'Quick Quitter')))
  const { data: rm } = await supabase.from('rooms').select('current_turn_team_id').eq('id', roomId).single()
  const alpha = await teamRow('Start Alpha'), bravo = await teamRow('Start Bravo')
  check('1  first pick went to a team with players', rm.current_turn_team_id === alpha.id || rm.current_turn_team_id === bravo.id, `turn=${rm.current_turn_team_id}`)
  await shot(host, '1-host-after-start')

  // ══ 2. Skip intros confirm ══
  await hasText(host, 'Category Intros', 15000, 'intro panel')
  await click(host, 'Skip intros')
  await sleep(400)
  check('2  Skip intros asks first', await pageHas(host, 'Skip the rest of the intros?'))
  check('2  intros still open after first tap', await pageHas(host, 'Category Intros'))
  await shot(host, '2-skip-intros-confirm')
  await click(host, 'Cancel')
  await sleep(400)
  check('2  Cancel backs out, intros still open', await pageHas(host, 'Category Intros') && !(await pageHas(host, 'Skip the rest of the intros?')))
  await click(host, 'Skip intros')
  await sleep(6800)
  check('2  prompt auto-dismisses after ~6s, intros still open', !(await pageHas(host, 'Skip the rest of the intros?')) && await pageHas(host, 'Category Intros'))
  await click(host, 'Skip intros'); await click(host, 'Skip')
  await sleep(1500)
  check('2  confirming skips to the board', !(await pageHas(host, 'Category Intros')))
  const s = await a.evaluate(() => [...document.querySelectorAll('p.font-black.uppercase.leading-tight.text-amber-50')].filter(p => getComputedStyle(p).opacity !== '0').length)
  check('2  phones show the board after skip', s > 0, `${s} headers shown`)

  // ══ 3. End round early confirm ══
  await click(host, 'End Round 1 early')
  await sleep(400)
  check('3  End round early asks first', await pageHas(host, 'with clues left?'))
  check('3  round not ended by first tap', !(await pageHas(host, 'Show Scores & Start')))
  await shot(host, '3-end-round-confirm')
  await click(host, 'Cancel')
  await sleep(400)
  check('3  Cancel keeps the round going', !(await pageHas(host, 'Show Scores & Start')) && await buttonExists(host, 'End Round 1 early'))
  await click(host, 'End Round 1 early'); await click(host, 'End round')
  await sleep(800)
  check('3  confirming ends the round (transition panel shown)', await pageHas(host, 'Show Scores & Start'))

  log('RESULT', checks.filter(c => c.pass).length + '/' + checks.length, 'passed')
  for (const c of checks.filter(c => !c.pass)) log('  FAILED:', c.name, c.detail)
} catch (e) {
  console.error('ABORTED: ' + e.message)
  log('PARTIAL', checks.filter(c => c.pass).length + '/' + checks.length, 'passed before abort')
  process.exitCode = 1
} finally {
  await sleep(1500)
  await browser.close()
  process.exit()
}
