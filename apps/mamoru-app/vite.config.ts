import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'

// otto/mamoru#481 (dev only, fixtures mode): GET /__replay/<prefix>.json serves what scripts/replay.ts wrote to .replay/
// (gitignored), for ?replay=<prefix>. Never in a build: the plugin is `apply: 'serve'` and only with VITE_FIXTURES=1, and it
// answers loopback clients only.
const replay = (): Plugin => ({
  name: 'mamoru-replay',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use('/__replay/', (req, res) => {
      // One owner's real figures: answered to this machine only, never to the LAN (a `--host` dev server).
      const from = req.socket.remoteAddress ?? ''
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(from)) return void ((res.statusCode = 404), res.end())
      const name = (req.url ?? '').replace(/^\//, '').split('?')[0] ?? ''
      if (!/^[0-9a-f][0-9a-f-]{7,}\.json$/.test(name)) return void ((res.statusCode = 404), res.end())
      try {
        res.setHeader('content-type', 'application/json')
        res.end(readFileSync(join(process.cwd(), '.replay', name)))
      } catch {
        res.statusCode = 404
        res.end()
      }
    })
  },
})

// The SPA talks only to /api on its own origin. In dev that is `wrangler dev` on 8787,
// or the origin in MAMORU_API_ORIGIN (e.g. https://app.mamoru.lol) to try the SPA against a deployed API.
const API_ORIGIN = process.env.MAMORU_API_ORIGIN ?? 'http://localhost:8787'

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  if (command === 'build' && env.VITE_FIXTURES === '1') {
    throw new Error('VITE_FIXTURES=1 is dev only. Fixtures never ship in the production build.')
  }
  return {
    plugins: [react(), tailwindcss(), ...(command === 'serve' && env.VITE_FIXTURES === '1' ? [replay()] : [])],
    build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
    server: {
      // The API refuses POSTs from a foreign Origin, so the proxy presents the API's own origin.
      proxy:
        env.VITE_FIXTURES === '1' ? undefined : { '/api': { target: API_ORIGIN, changeOrigin: true, headers: { origin: API_ORIGIN } } },
    },
  }
})
