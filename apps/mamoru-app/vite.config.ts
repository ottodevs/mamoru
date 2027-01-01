import { build as viteBuild, defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { FORMAT } from './src/web/lib/ink-format.ts'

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

// otto/mamoru#593: the WalletConnect picker (Reown AppKit) is built on its own into dist/wc/, after the app. Inside the app's
// build its modules (and the viem it shares with the app) reshaped the app's chunks and added about 57 kB gzipped to the
// first load; on its own it adds nothing there and loads only when "Add a wallet" opens it (WALLET_CONNECT_URL).
const walletConnectBundle = (): Plugin => ({
  name: 'mamoru-walletconnect-bundle',
  apply: 'build',
  async closeBundle() {
    await viteBuild({
      configFile: false,
      publicDir: false,
      logLevel: 'warn',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      build: {
        outDir: 'dist/wc',
        emptyOutDir: true,
        sourcemap: false,
        minify: true,
        lib: { entry: 'src/web/lib/wallet-connect.ts', formats: ['es'], fileName: () => 'wallet-connect.js' },
      },
    })
  },
})

// otto/mamoru#656: the ink of the Security panel, each part whole in a file whose name does not change (dist/ink/<format>/, loaded by
// src/web/lib/ink-parts.ts): a tab opened before a deploy still finds it, and without the app's chunks.
const inkBundle = (): Plugin[] => [{
  name: 'mamoru-ink-bundle',
  apply: 'build',
  async closeBundle() {
    for (const [i, name] of ['sumi-stage', 'sumi-plain', 'sumi-plain-worker', 'sumi-plain-draw', 'sumi-fields-js'].entries())
      await viteBuild({
        configFile: false,
        publicDir: false,
        logLevel: 'warn',
        define: { 'import.meta.env.VITE_APP_COMMIT': JSON.stringify(buildCommit()) },
        build: { outDir: `dist/ink/${FORMAT}`, emptyOutDir: i === 0, sourcemap: false, minify: true, lib: { entry: `src/web/lib/${name}.ts`, formats: ['es'], fileName: () => `${name}.js` } },
      })
  },
}, {
  name: 'mamoru-ink-source',
  apply: 'serve',
  // Without `v`: the dev server lets a browser keep for a year what has one.
  configureServer: (server) =>
    void server.middlewares.use((req, _res, next) => {
      const [, name, query] = new RegExp(`^/ink/${FORMAT}/([\\w-]+)\\.js\\?(.*)`).exec(req.url ?? '') ?? []
      if (name) req.url = `/src/web/lib/${name}.ts?${query!.replace(/\bv=[^&]*&?/, '')}`
      next()
    }),
}]

// otto/mamoru#545: the commit this build is made from, shown in Settings → Version. The release scripts build inside a git
// worktree of the sha they deploy (scripts/release/lib/snapshot.ts), so this is that sha. `dev` when git cannot answer.
function buildCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'dev'
  } catch {
    return 'dev'
  }
}

// otto/mamoru#615: the Safes the browser takes for the team's (packages/account/team-safe/built.ts), from the same MAMORU_TEAM_SAFE* as the
// servers have. None when the build has none of them; a value that cannot be read stops the build. In a process of its own: node does
// not run all of the TypeScript it needs.
function teamSafes(): string {
  if (!Object.keys(process.env).some((k) => k.startsWith('MAMORU_TEAM_SAFE') && process.env[k])) return ''
  return execFileSync('bun', [new URL('../../packages/account/team-safe/for-build.ts', import.meta.url).pathname], { encoding: 'utf8' }).trim()
}

// The one of the fixtures (src/web/fixtures/client.ts). Never in a build, which refuses the fixtures.
const FIXTURE_TEAM_SAFES = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65:1'

// The SPA talks only to /api on its own origin. In dev that is `wrangler dev` on 8787,
// or the origin in MAMORU_API_ORIGIN (e.g. https://app.mamoru.lol) to try the SPA against a deployed API.
const API_ORIGIN = process.env.MAMORU_API_ORIGIN ?? 'http://localhost:8787'

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  if (command === 'build' && env.VITE_FIXTURES === '1') {
    throw new Error('VITE_FIXTURES=1 is dev only. Fixtures never ship in the production build.')
  }
  return {
    define: { 'import.meta.env.VITE_APP_COMMIT': JSON.stringify(buildCommit()), 'import.meta.env.VITE_TEAM_SAFES': JSON.stringify(env.VITE_FIXTURES === '1' ? FIXTURE_TEAM_SAFES : teamSafes()) },
    plugins: [react(), tailwindcss(), walletConnectBundle(), inkBundle(), ...(command === 'serve' && env.VITE_FIXTURES === '1' ? [replay()] : [])],
    build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
    server: {
      // The API refuses POSTs from a foreign Origin, so the proxy presents the API's own origin.
      proxy:
        env.VITE_FIXTURES === '1' ? undefined : { '/api': { target: API_ORIGIN, changeOrigin: true, headers: { origin: API_ORIGIN } } },
    },
  }
})
