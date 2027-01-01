// otto/mamoru#623: the files `lab:parity` writes. A result has amounts of real accounts, and with a block next to one it can be
// told whose they are: private to who runs it, and never where a commit would take it.
import { existsSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** Throws unless `file` can be written by `writeNew`. `record`: the operator's folder, which is only read. */
export function checkNew(file: string, record: string): void {
  const dir = realpathSync(dirname(resolve(file)))
  if (existsSync(file)) throw new Error(`${file} exists`)
  if (existsSync(record) && `${dir}/`.startsWith(`${realpathSync(record)}/`)) throw new Error(`${file} is in the folder of the record, which is only read`)
  for (let d = dir; ; d = dirname(d)) {
    // A file in a worktree or a submodule, a folder with its HEAD in a repo of its own.
    const git = join(d, '.git')
    if (existsSync(git) && (statSync(git).isFile() || existsSync(join(git, 'HEAD')))) throw new Error(`${file} is in a git checkout: a result stays out of the repo`)
    if (d === dirname(d)) return
  }
}

export function writeNew(file: string, text: string, record: string): void {
  checkNew(file, record)
  writeFileSync(file, text, { flag: 'wx', mode: 0o600 })
}
