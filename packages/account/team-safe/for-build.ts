// Run by apps/mamoru-app/vite.config.ts: what the browser knows of the team's Safes (built.ts), from this environment (otto/mamoru#615).
import { teamSafesForBuild } from './index.ts'

console.log(teamSafesForBuild(process.env))
