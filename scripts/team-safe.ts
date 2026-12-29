#!/usr/bin/env bun
// otto/mamoru#615: `bun run team:safe <signer> [<signer> | --second <signer>] [--salt n] [--proof <sig>]…`. It prints transactions and
// values to configure, and sends nothing. The code lives in @mamoru/scenarios
// (packages/scenarios/team-safe/cli.ts), where viem and the registry resolve and the typecheck covers it.
import '../packages/scenarios/team-safe/cli.ts'
