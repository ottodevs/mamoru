// The Worker's entry (wrangler.jsonc `main`). worker.ts keeps the fetch and cron handlers (and stays importable by
// tests); the AgentReads RPC entrypoint of spec 015 is exported beside them, since a named entrypoint must be an export
// of the main module.
export { default } from './worker.ts'
export { AgentReads } from './agent-reads.ts'
