#!/usr/bin/env bun
// otto/mamoru#496: `bun run monad:deploy-webauthn-factory [--execute] [--rpc <url>]`. The code lives in @mamoru/scenarios
// (packages/scenarios/monad/webauthn-factory-cli.ts), where viem and the registry resolve and the typecheck covers it.
import '../../packages/scenarios/monad/webauthn-factory-cli.ts'
