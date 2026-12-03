// Rotate-phone warning: keyboard-shrunk portrait viewport must NOT show it; a real
// landscape phone must; desktop must not.
import puppeteer from 'puppeteer-core'
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true })
const cases = [
  ['portrait, keyboard down', { width: 412, height: 860, mobile: true, so: 'portraitPrimary', sw: 412, sh: 915 }, false],
  ['portrait, keyboard up', { width: 412, height: 390, mobile: true, so: 'portraitPrimary', sw: 412, sh: 915 }, false],
  ['landscape phone', { width: 915, height: 360, mobile: true, so: 'landscapePrimary', sw: 915, sh: 412 }, true],
  ['desktop small window', { width: 900, height: 400, mobile: false, so: 'landscapePrimary', sw: 1920, sh: 1080 }, false],
]
let fail = 0
for (const [name, c, want] of cases) {
  const p = await browser.newPage()
  const s = await p.createCDPSession()
  await s.send('Emulation.setTouchEmulationEnabled', { enabled: c.mobile, maxTouchPoints: 5 })
  await s.send('Emulation.setEmitTouchEventsForMouse', { enabled: c.mobile })
  await s.send('Emulation.setDeviceMetricsOverride', { width: c.width, height: c.height, deviceScaleFactor: 2, mobile: c.mobile,
    screenWidth: c.sw, screenHeight: c.sh, screenOrientation: { type: c.so, angle: c.so.startsWith('landscape') ? 90 : 0 } })
  await p.goto('http://localhost:4173/play', { waitUntil: 'networkidle2' })
  const shown = await p.evaluate(() => [...document.querySelectorAll('p')].some(e => e.textContent === 'Please rotate your phone'))
  const ok = shown === want; if (!ok) fail++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: warning ${shown ? 'shown' : 'hidden'}`)
  await p.close()
}
await browser.close()
process.exit(fail ? 1 : 0)
