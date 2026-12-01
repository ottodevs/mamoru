import { chromium } from '@playwright/test'
const OUT = process.env.OUT ?? '/tmp/claude-1000/-home-otto-box-noema/d8daf26b-9eab-4004-8d24-dc7200804b82/scratchpad/dash-v2/replay/'
const B = process.env.B ?? 'http://localhost:5481'
const accts = (process.env.ACCTS ?? '3e4d1d49 c9d4179b 88264d2f b54dda3a 189692ff').split(' ')
const suffix = process.env.SUFFIX ?? ''
const browser = await chromium.launch({ executablePath: '/home/otto/.nix-profile/bin/chromium' })
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: w === 390 ? 844 : 900 }, deviceScaleFactor: 1 })
  const p = await ctx.newPage()
  p.on('pageerror', (e) => console.log('pageerror', e.message))
  for (const a of accts) {
    await p.goto(`${B}/?replay=${a}`)
    await p.waitForTimeout(3500)
    await p.screenshot({ path: `${OUT}${a}-${w}${suffix}.png`, fullPage: true })
    const open = await p.$('[data-testid="vs-idle-toggle"]')
    if (open) { await open.click(); await p.waitForTimeout(600); await p.screenshot({ path: `${OUT}${a}-${w}-open${suffix}.png`, fullPage: false }) }
  }
  await ctx.close()
}
await browser.close()
