// Fresh projector load against whatever lobby is current; fit-check + screenshots.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.join(DIR, 'lobby-sides-shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const browser = await puppeteer.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true })
let ok = true
try {
  const page = await browser.newPage()
  for (const [w, h] of [[1920, 1080], [1280, 720], [1024, 768], [1366, 768]]) {
    await page.setViewport({ width: w, height: h })
    await page.goto('http://localhost:4173/projector', { waitUntil: 'networkidle2' })
    await sleep(3500)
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
      const left = chips.filter(c => qr && c.getBoundingClientRect().right <= qr.left).length
      return { n: chips.length, left, bad, font: chips[0] && getComputedStyle(chips[0].querySelector('p')).fontSize }
    })
    console.log(`${w}x${h}: ${r.n} chips (${r.left} left / ${r.n - r.left} right), font ${r.font}, ${r.bad.length ? 'PROBLEMS: ' + r.bad.join('; ') : 'all in view'}`)
    if (r.bad.length) ok = false
    await page.screenshot({ path: path.join(SHOTS, `fresh-${w}x${h}.png`) })
  }
} finally { await browser.close() }
console.log(ok ? 'PASS' : 'FAIL')
