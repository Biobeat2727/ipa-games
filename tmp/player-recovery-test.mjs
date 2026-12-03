// Isolated regression rehearsal: node tmp/player-recovery-test.mjs
// Starts its own Vite with dummy credentials. Uses the REAL Supabase client;
// intercepts localhost REST requests in Chromium. No production requests allowed.
import puppeteer from 'puppeteer-core'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from '../node_modules/typescript/lib/typescript.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const base = 'http://127.0.0.1:4188'
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '4188', '--strictPort'], {
  cwd: root, windowsHide: true,
  env: { ...process.env, VITE_SUPABASE_URL: base + '/mock', VITE_SUPABASE_ANON_KEY: 'isolated-rehearsal', VITE_ABLY_KEY: 'isolated.placeholder:placeholder' },
  stdio: 'pipe',
})
let serverOutput = ''
server.stdout.on('data', b => { serverOutput += b })
server.stderr.on('data', b => { serverOutput += b })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let browser
let checks = 0
const pass = label => { console.log('PASS', label); checks++ }
const ably = `const ch={state:'attached',subscribe(){},unsubscribe(){},on(){},off(){},publish:async()=>{}};
export const ablyClient={channels:{get:()=>ch},connection:{state:'connected',on(){},off(){}},auth:{clientId:'audit'}};
export const serverNow=()=>Date.now();export const getClockOffsetMs=()=>0;export const syncServerClock=async()=>{};`

function fixture(config) {
  const now = new Date().toISOString()
  const room = { id: 'r', code: 'ABCDEF', host_id: 'h', status: config.status || 'round_2', created_at: now,
    current_turn_team_id: 'a', current_question_id: null, pending_question_id: null, buzz_opened_at: null,
    final_phase: config.finalPhase || null, final_question_id: config.finalPhase === 'question' ? 'q4' : null,
    final_response_deadline_at: new Date(Date.now() + 90000).toISOString(),
    final_review_team_id: config.finalPhase === 'review' ? 'a' : null, score_snapshots: [] }
  const teams = [{ id: 'a', name: 'Alpha', score: 1000 }, { id: 'b', name: 'Bravo', score: 1500 }]
    .map(t => ({ ...t, room_id: 'r', is_active: !(config.inactive && t.id === 'a'), created_at: now }))
  const questions = [1, 2, 3, 4].map(n => ({ id: 'q' + n, category_id: 'cat' + n,
    answer: 'Clue for round ' + n, correct_question: 'Expected answer', point_value: n === 4 ? null : n * 100,
    is_answered: false, is_double_tap: false }))
  return { rooms: config.noRoom ? [] : [room], teams,
    categories: [1, 2, 3, 4].map(n => ({ id: 'cat' + n, room_id: 'r', round: n, name: 'Category ' + n, position: 0 })),
    questions, questions_public: questions,
    players: config.fresh ? [] : [{ id: 'player', team_id: 'a', session_id: 'p', nickname: 'Pat', created_at: now }],
    buzzes: [], wagers: ['question', 'review'].includes(config.finalPhase) ? [{ id: 'w', room_id: 'r', team_id: 'a',
      amount: 500, response: config.finalPhase === 'review' ? 'response' : null, status: 'pending', submitted_at: null }] : [] }
}

// Same effects as the real functions: one seat per device per room (other seats in
// the room retired, earlier rooms kept), idempotent team ids, own-team wager only.
function mockRpc(db, fn, a) {
  const roomOf = teamId => db.teams.find(t => t.id === teamId)?.room_id
  const join = () => {
    const room = roomOf(a.p_team_id)
    let seat = db.players.find(p => p.team_id === a.p_team_id && p.session_id === a.p_device_id)
    if (!seat) {
      seat = { id: 'seat-' + db.players.length, team_id: a.p_team_id, session_id: a.p_device_id, nickname: a.p_nickname, created_at: new Date().toISOString() }
      db.players.push(seat)
    }
    db.players = db.players.filter(p => p === seat || p.session_id !== a.p_device_id || roomOf(p.team_id) !== room)
    return [seat]
  }
  if (fn === 'join_team') return join()
  if (fn === 'create_team') {
    let team = db.teams.find(t => t.id === a.p_team_id)
    if (!team) {
      team = { id: a.p_team_id, room_id: a.p_room_id, name: a.p_name, score: 0, is_active: true, created_at: new Date().toISOString() }
      db.teams.push(team)
    }
    join()
    return [team]
  }
  if (fn === 'leave_team') {
    const before = db.players.length
    db.players = db.players.filter(p => p.session_id !== a.p_device_id || (a.p_team_id && p.team_id !== a.p_team_id))
    return before - db.players.length
  }
  if (fn === 'get_my_final_wager') {
    const seat = db.players.find(p => p.session_id === a.p_device_id && roomOf(p.team_id) === a.p_room_id)
    return db.wagers.filter(w => seat && w.team_id === seat.team_id && w.room_id === a.p_room_id)
      .map(w => ({ wager_id: w.id, team_id: w.team_id, amount: w.amount, response: w.response, status: w.status, submitted_at: w.submitted_at }))
  }
  throw new Error('Unmocked rpc ' + fn)
}

async function setup(config = {}) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport({ width: 390, height: 844 })
  const state = { db: fixture(config), config, calls: [], pending: [], aborts: 0, errors: [], forbidden: [] }
  if (config.duplicates) state.db.players.push({ ...state.db.players[0], id: 'duplicate' })
  page.on('pageerror', e => state.errors.push(e.message))
  page.on('requestfailed', r => { if (r.url().includes('/mock/rest/') && r.failure()?.errorText.includes('ABORTED')) state.aborts++ })
  await page.setRequestInterception(true)
  page.on('request', async r => {
    try {
      const u = new URL(r.url())
      if (u.origin !== base && u.protocol !== 'data:') { state.forbidden.push(u.origin); return await r.abort() }
      if (u.pathname === '/src/lib/ably.ts') return await r.respond({ status: 200, contentType: 'application/javascript', body: ably })
      if (!u.pathname.startsWith('/mock/rest/v1/')) return await r.continue()
      const table = u.pathname.split('/').at(-1)
      const method = r.method()
      const call = { table, method, params: u.searchParams, at: Date.now() }
      state.calls.push(call)
      const fail = config.fail?.(call, state)
      if (fail) return await r.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Injected failure', code: 'TEST' }) })
      if (u.pathname.includes('/rpc/')) {
        const result = mockRpc(state.db, table, JSON.parse(r.postData() || '{}'))
        if (config.hold?.(call)) await new Promise(resolve => state.pending.push(resolve))
        if (config.delay) await sleep(config.delay)
        const single = r.headers().accept?.includes('application/vnd.pgrst.object+json')
        return await r.respond({ status: 200, contentType: 'application/json',
          body: JSON.stringify(single && Array.isArray(result) ? result[0] ?? null : result) })
      }
      let rows = (state.db[table] || []).filter(row => [...u.searchParams].every(([key, value]) => {
        if (value.startsWith('eq.')) return String(row[key]) === value.slice(3)
        if (value.startsWith('neq.')) return String(row[key]) !== value.slice(4)
        if (value.startsWith('gte.')) return String(row[key]) >= value.slice(4)
        if (value.startsWith('in.(')) return value.slice(4, -1).split(',').includes(String(row[key]))
        if (value === 'is.null') return row[key] == null
        return true
      }))

      if (method === 'POST') {
        const body = JSON.parse(r.postData())
        rows = (Array.isArray(body) ? body : [body]).map(item => ({ id: 'new-' + state.calls.length,
          score: 0, is_active: true, created_at: new Date().toISOString(), ...item }))
        state.db[table].push(...rows)
      }
      if (method === 'DELETE') state.db[table] = state.db[table].filter(row => !rows.includes(row))
      if (u.searchParams.has('limit')) rows = rows.slice(0, Number(u.searchParams.get('limit')))
      // Capture success data BEFORE the hold, so a stale response is truly stale.
      const result = structuredClone(rows)
      if (config.hold?.(call)) await new Promise(resolve => state.pending.push(resolve))
      if (config.delay) await sleep(config.delay)
      const single = r.headers().accept?.includes('application/vnd.pgrst.object+json')
      await r.respond({ status: method === 'POST' ? 201 : 200, contentType: 'application/json', body: JSON.stringify(single ? result[0] ?? null : result) })
    } catch { /* A genuine fetch abort may dispose the intercepted request. */ }
  })
  await page.evaluateOnNewDocument(fresh => {
    localStorage.setItem('trivia_device_id', 'p')
    localStorage.setItem('trivia_device_secret', '0'.repeat(64))
    if (!fresh) localStorage.setItem('trivia_team_id', 'a')
  }, config.fresh)
  await page.goto(base + '/play')
  return { ...state, state, page, close: async () => {
    state.pending.splice(0).forEach(resolve => resolve())
    assert.deepEqual(state.errors, [], 'No browser runtime errors')
    assert.deepEqual(state.forbidden, [], 'No external backend requests')
    await context.close()
  } }
}
const until = (p, text, timeout = 18000) => p.waitForFunction(t => document.body.innerText.includes(t), { timeout }, text)
async function click(p, text) {
  const clicked = await p.evaluate(t => { const b = [...document.querySelectorAll('button')].find(b => !b.disabled && b.innerText.includes(t)); b?.click(); return !!b }, text)
  assert.ok(clicked, 'Enabled button: ' + text)
}
async function freshTeam(t, name) {
  await until(t.page, 'With a team'); await click(t.page, 'With a team')
  await t.page.waitForSelector('input[placeholder="Your name"]'); await t.page.type('input[placeholder="Your name"]', 'Pat')
  await click(t.page, 'Next'); await until(t.page, 'Now pick your team'); await click(t.page, 'Create New Team')
  await t.page.type('input[placeholder="Team name"]', name); await click(t.page, 'Create & Join')
}

try {
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) throw new Error(serverOutput)
    try { if ((await fetch(base)).ok) break } catch {}
    await sleep(200)
  }
  browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-background-networking'] })
  // Adversarial transport: even a request that ignores AbortSignal and later
  // succeeds must not complete the cancelled operation.
  const code = ts.transpileModule(await readFile(new URL('../src/lib/playerRecovery.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  const { playerRequest } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  const parent = new AbortController()
  let release, committed = false
  const pending = playerRequest(() => new Promise(resolve => { release = resolve }), parent.signal)
    .then(() => { committed = true })
  await Promise.resolve(); parent.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  release({ team: 'Alpha' }); await sleep(0); assert.equal(committed, false)
  pass('Cancelled recovery discards late success even when transport ignores abort')

  let t = await setup({ duplicates: true })
  await until(t.page, 'CATEGORY 2'); assert.equal(t.db.players.length, 2)
  assert.ok(t.calls.every(c => c.method === 'GET')); pass('Duplicate membership restores without writes using real maybeSingle/limit'); await t.close()

  t = await setup({ status: 'finished', delay: 2500 })
  const started = Date.now(); await until(t.page, 'GAME OVER', 25000)
  assert.ok(Date.now() - started > 8000); assert.equal(t.state.aborts, 0)
  pass('Slow successful restore spans more than eight seconds without restarting'); await t.close()

  const offlineUntil = Date.now() + 20000
  t = await setup({ fail: c => ['teams', 'players'].includes(c.table) && Date.now() < offlineUntil })
  await until(t.page, 'Rejoin game'); await until(t.page, 'CATEGORY 2', 30000)
  assert.equal(await t.page.evaluate(() => localStorage.getItem('trivia_team_id')), 'a')
  pass('Long outage recovers automatically without clearing membership'); await t.close()

  let hold = true
  t = await setup({ hold: c => hold && c.table === 'players' && c.params.has('session_id') })
  await until(t.page, 'Rejoin game'); await click(t.page, 'Try again now')
  assert.ok(await t.page.evaluate(() => document.body.innerText.includes('Rejoin game')))
  assert.equal(t.state.aborts, 0)
  await sleep(2500); assert.ok(t.state.aborts > 0, 'Eight-second deadline aborted real Supabase fetch')
  hold = false
  t.state.pending.splice(0).forEach(resolve => resolve())
  await until(t.page, 'CATEGORY 2'); pass('Deadline aborts a stalled real request and retries; manual retry preserves controls and in-flight work'); await t.close()

  hold = true
  t = await setup({ hold: c => hold && c.table === 'players' && c.params.has('session_id') })
  await until(t.page, 'Rejoin game'); await click(t.page, 'Rejoin game'); hold = false
  await until(t.page, 'Now pick your team'); await click(t.page, 'Bravo'); await until(t.page, '1500 pts')
  t.state.pending.splice(0).forEach(resolve => resolve()); await sleep(600)
  assert.equal(await t.page.evaluate(() => localStorage.getItem('trivia_team_id')), 'b')
  assert.ok((await t.page.evaluate(() => document.body.innerText)).includes('Bravo'))
  assert.deepEqual(t.db.players.map(p => p.team_id), ['b']); assert.equal(t.db.teams[0].score, 1000)
  assert.ok(t.state.aborts > 0); pass('Rejoin cancels Alpha, joins Bravo, ignores delayed Alpha success, and removes old membership'); await t.close()

  let fail = true
  t = await setup({ status: 'finished', fail: c => fail && c.table === 'players' })
  await until(t.page, 'Rejoin game'); fail = false; await click(t.page, 'Rejoin game'); await until(t.page, 'GAME OVER')
  assert.equal(await t.page.evaluate(() => localStorage.getItem('trivia_team_id')), 'a')
  pass('Rejoin restores finished standings and saved team'); await t.close()

  t = await setup({ fresh: true, status: 'lobby' }); await freshTeam(t, 'Fresh Crew'); await until(t.page, 'Waiting for the host')
  assert.equal(t.calls.filter(c => c.table === 'create_team').length, 1)
  assert.equal(t.db.teams.filter(x => x.name === 'Fresh Crew').length, 1)
  assert.equal(t.db.players.length, 1)
  pass('Fresh team creation joins lobby through recovery with one team and one seat'); await t.close()

  let failLookup = true
  // create_team succeeds (team + seat exist), then the confirming join fails: the
  // retry must reuse the same team id rather than orphan or duplicate it.
  t = await setup({ fresh: true, status: 'lobby', fail: (c, s) => failLookup && c.table === 'join_team' && s.db.teams.some(t => t.name === 'Retry Crew') })
  await freshTeam(t, 'Retry Crew'); await until(t.page, 'Could not join your team')
  failLookup = false; await click(t.page, 'Create & Join'); await until(t.page, 'Waiting for the host')
  assert.equal(t.db.teams.filter(t => t.name === 'Retry Crew').length, 1)
  assert.equal(t.db.players.length, 1); pass('Failed lookup after creation retries the confirmed team without orphaning it'); await t.close()

  for (const phase of ['wager', 'question', 'review']) {
    t = await setup({ status: 'final_jeopardy', finalPhase: phase })
    await until(t.page, phase === 'wager' ? 'Lock In Wager' : phase === 'question' ? 'Submit Response' : 'reviewing answers')
    pass('Final Tap recovery: ' + phase); await t.close()
  }
  t = await setup({ status: 'final_jeopardy', finalPhase: 'wager', inactive: true })
  await until(t.page, 'Your night ends here'); pass('Inactive Final team recovers eliminated screen'); await t.close()

  hold = true
  t = await setup({ hold: c => hold && c.table === 'players' && c.params.has('session_id') })
  await until(t.page, 'Rejoin game'); t.db.players = []; hold = false
  await sleep(3000); t.state.pending.splice(0).forEach(resolve => resolve())
  await until(t.page, 'With a team'); assert.equal(await t.page.evaluate(() => localStorage.getItem('trivia_team_id')), null)
  pass('Membership removed during recovery returns to join flow'); await t.close()
  // A no-room Rejoin must not leak its team-picker intent into a later join.
  hold = true
  t = await setup({ hold: c => hold && c.table === 'players' && c.params.has('session_id') })
  await until(t.page, 'Rejoin game')
  const nextRoom = { ...t.db.rooms[0], status: 'lobby' }; t.db.rooms = []; t.db.players = []
  await click(t.page, 'Rejoin game'); hold = false
  await until(t.page, 'Waiting for host to open a lobby')
  t.db.rooms = [nextRoom]; await until(t.page, 'With a team')
  await click(t.page, 'With a team'); await t.page.waitForSelector('input[placeholder="Your name"]')
  await t.page.type('input[placeholder="Your name"]', 'Pat'); await click(t.page, 'Next')
  await until(t.page, 'Now pick your team')
  // Simulate a kick immediately after the membership insert was acknowledged.
  t.config.fail = (c, state) => {
    if (c.table === 'players' && c.method === 'GET' && state.calls.some(x => x.table === 'join_team')) state.db.players = []
    return false
  }
  await click(t.page, 'Alpha'); await until(t.page, 'With a team')
  pass('No-room Rejoin intent is cleared before a later membership miss'); await t.close()

  let failCleanup = true
  hold = true
  t = await setup({ hold: c => hold && c.table === 'players' && c.params.has('session_id'),
    fail: c => failCleanup && c.table === 'join_team' })
  t.db.teams.push({ ...t.db.teams[0], id: 'old-team', room_id: 'previous-night', name: 'Past Team' })
  t.db.players.push({ id: 'past-player', team_id: 'old-team', session_id: 'p' })
  await until(t.page, 'Rejoin game'); await click(t.page, 'Rejoin game'); hold = false
  await until(t.page, 'Now pick your team'); await click(t.page, 'Bravo')
  await until(t.page, 'Could not join your team')
  assert.equal(t.db.players.length, 2) // join_team is atomic: nothing changed, not reported as a join.
  failCleanup = false; await click(t.page, 'Bravo'); await until(t.page, '1500 pts')
  assert.deepEqual(t.db.players.map(p => p.team_id).sort(), ['b', 'old-team'])
  pass('Failed team switch is retryable and preserves memberships from earlier rooms'); await t.close()
  console.log(checks + ' checks passed')
} finally {
  await browser?.close()
  server.kill()
}
