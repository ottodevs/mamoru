/**
 * The archive nodes a script reads the past from: BACKFILL_RPC_URL, separated by commas. There is no default: these reads go
 * out from the operator's host, and thousands of them starve any provider it uses too, so whoever runs one names a node that
 * is not in the operator's MAMORU_RPC_* lists.
 */
export function archiveUrls(): string[] {
  const urls = (process.env.BACKFILL_RPC_URL ?? '').split(',').map((u) => u.trim()).filter(Boolean)
  if (!urls.length) throw new Error('BACKFILL_RPC_URL is not set: give one or more archive nodes the operator does not use')
  return urls
}
