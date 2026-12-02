import { chromium } from '@playwright/test'
const OUT = '/tmp/claude-1000/-home-otto-box-noema/d8daf26b-9eab-4004-8d24-dc7200804b82/scratchpad/dash-v2/488/'
const B = 'http://localhost:5488'
const T = 'Q'.repeat(42) + 'w'
const browser = await chromium.launch({ executablePath: '/home/otto/.nix-profile/bin/chromium' })
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: w === 390 ? 844 : 900 }, deviceScaleFactor: 1 })
  const p = await ctx.newPage()
  p.on('pageerror', (e) => console.log('pageerror', e.message))
  await p.goto(`${B}/support-signin#${T}`)
  await p.waitForSelector('[data-testid="support-signin"]')
  await p.waitForTimeout(1500)
  console.log(w, 'url after load', p.url())
  await p.screenshot({ path: `${OUT}ready-${w}.png` })
  // No authenticator in headless: the prompt fails like a closed one.
  const cdp = await ctx.newCDPSession(p)
  await cdp.send('WebAuthn.enable')
  await p.click('[data-testid="support-signin"] button.ob-btn')
  await p.waitForSelector('[data-testid="support-signin-cancelled"], [data-testid="support-signin-unsupported"], [data-testid="support-signin-failed"]', { timeout: 130000 })
  await p.waitForTimeout(400)
  await p.screenshot({ path: `${OUT}cancelled-${w}.png` })
  await p.goto(`${B}/support-signin`)
  await p.waitForSelector('[data-testid="support-signin-invalid"]')
  await p.screenshot({ path: `${OUT}invalid-${w}.png` })
  await ctx.close()
}
await browser.close()
