import { SESSION_MARK } from '@mamoru/domain'

/** The browser's cookies, as a page has them. `mark` null: signed out. */
export function jar(mark: string | null = 'mark-5a7e') {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const all = new Map<string, string>([['another', 'x']])
  const set = (to: string | null) => void (to === null ? all.delete(`__Host-${SESSION_MARK}`) : all.set(`__Host-${SESSION_MARK}`, to))
  set(mark)
  const document = {
    get cookie() {
      return [...all].map(([k, v]) => `${k}=${v}`).join('; ')
    },
    set cookie(line: string) {
      const [pair = '', ...rest] = line.split('; ')
      const [k = '', v = ''] = pair.split('=')
      if (rest.includes('Max-Age=0')) all.delete(k)
      else all.set(k, v)
    },
  }
  Object.defineProperty(globalThis, 'document', { value: document, configurable: true, writable: true })
  return { set, back: () => (had ? Object.defineProperty(globalThis, 'document', had) : Reflect.deleteProperty(globalThis, 'document')) }
}
