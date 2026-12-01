import { chromium } from '@playwright/test'
const [url, out, w] = process.argv.slice(2)
const browser = await chromium.launch({ executablePath: '/home/otto/.nix-profile/bin/chromium' })
const ctx = await browser.newContext({ viewport: { width: +w, height: 900 } })
const p = await ctx.newPage()
await p.goto(url); await p.waitForTimeout(3500)
await p.screenshot({ path: out, fullPage: true })
await browser.close()
