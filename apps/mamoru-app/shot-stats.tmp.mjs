import { chromium } from '@playwright/test'
const OUT = '/tmp/claude-1000/-home-otto-box-noema/d8daf26b-9eab-4004-8d24-dc7200804b82/scratchpad/dash-v2/replay/stats/'
const B = process.env.B ?? 'https://beta.mamoru.lol'
const tag = process.env.TAG ?? 'beta'
const browser = await chromium.launch({ executablePath: '/home/otto/.nix-profile/bin/chromium' })
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: 1 })
  const p = await ctx.newPage()
  await p.goto(`${B}/stats`, { waitUntil: 'networkidle' })
  await p.waitForTimeout(3000)
  await p.screenshot({ path: `${OUT}${tag}-viewport-${w}.png` })
  const els = ['header', '.sx-hero', '.sx-split', '.sx-apr', '.sx-two', 'footer']
  for (const sel of els) {
    const loc = p.locator(sel).first()
    if (await loc.count()) { await loc.scrollIntoViewIfNeeded(); await p.waitForTimeout(1800); await loc.screenshot({ path: `${OUT}${tag}-${sel.replace(/[^a-z0-9]/g, '')}-${w}.png` }) }
    else console.log('missing', sel, w)
  }
  const txt = await p.locator('main').innerText()
  console.log('=== ', w, txt.slice(0, 1500).replace(/\n+/g, ' | '))
  await ctx.close()
}
await browser.close()
