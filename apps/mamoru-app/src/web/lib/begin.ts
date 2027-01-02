import { useEffect, useRef, type RefObject } from 'react'
import type { MoveKind } from './lost-answer.ts'

/** otto/mamoru#692: what the button that opens a screen has asked for already, once. */
export type Begin = RefObject<MoveKind | null>

/** Once: the screen can be drawn again while it is open, and then nobody has asked. */
export function asked(begin: Begin | undefined, kind: MoveKind): boolean {
  if (begin?.current !== kind) return false
  begin.current = null
  return true
}

/** The notice's button is the first of the two taps, as it was when the steps were in the notice: the screen that it opens prepares at once. */
export function useBegin(begin: Begin | undefined, kind: MoveKind, prepare: () => Promise<void>): void {
  const now = useRef(prepare)
  now.current = prepare
  useEffect(() => {
    if (asked(begin, kind)) void now.current()
  }, [begin, kind])
}
