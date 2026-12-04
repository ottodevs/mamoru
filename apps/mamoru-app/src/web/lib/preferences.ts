// otto/mamoru#545, behind the /ops flag settings_menu: the per-device preferences the Settings card shows. Each one lists
// only the options that exist today; adding a language or a theme is one entry here (and its strings or tokens).
import { useSyncExternalStore } from 'react'

/** Languages the app is written in. English only for now: the setting is wired so the next one is an entry here. */
export const LANGUAGES = [{ code: 'en', label: 'English' }] as const
export type Language = (typeof LANGUAGES)[number]['code']

/**
 * Themes the design tokens support. styles.css defines one palette (paper, rice, ink, emerald…) and no dark values, so
 * Light is the only theme; Dark and System are added here once dark tokens exist.
 */
export const THEMES = [{ id: 'light', label: 'Light' }] as const
export type Theme = (typeof THEMES)[number]['id']

export type Preferences = { language: Language; theme: Theme }
export const DEFAULT_PREFERENCES: Preferences = { language: 'en', theme: 'light' }

type PrefStore = Pick<Storage, 'getItem' | 'setItem'>
const KEY = { language: 'mamoru:pref:language', theme: 'mamoru:pref:theme' } as const
const EVENT = 'mamoru:prefs'

function local(): PrefStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const isLanguage = (v: unknown): v is Language => LANGUAGES.some((l) => l.code === v)
const isTheme = (v: unknown): v is Theme => THEMES.some((t) => t.id === v)

/** The stored preferences; anything unknown (an option that was removed, a blocked store) falls back to the default. */
export function readPreferences(store: () => PrefStore | null = local): Preferences {
  try {
    const s = store()
    const language = s?.getItem(KEY.language)
    const theme = s?.getItem(KEY.theme)
    return { language: isLanguage(language) ? language : DEFAULT_PREFERENCES.language, theme: isTheme(theme) ? theme : DEFAULT_PREFERENCES.theme }
  } catch {
    return DEFAULT_PREFERENCES
  }
}

/** Puts the preferences on <html>: `lang` and `data-theme`. Run at boot and on every change. */
export function applyPreferences(p: Preferences = readPreferences(), root: HTMLElement | undefined = typeof document === 'undefined' ? undefined : document.documentElement): void {
  if (!root) return
  root.lang = p.language
  root.dataset.theme = p.theme
}

export function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K], store: () => PrefStore | null = local): void {
  try {
    store()?.setItem(KEY[key], value)
  } catch {
    // Storage blocked: the choice holds for this page only.
  }
  applyPreferences({ ...readPreferences(store), [key]: value })
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(EVENT))
}

let snapshot: Preferences | null = null
let snapshotKey = ''
function current(): Preferences {
  const p = readPreferences()
  const k = `${p.language}|${p.theme}`
  if (k !== snapshotKey || !snapshot) {
    snapshot = p
    snapshotKey = k
  }
  return snapshot
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(EVENT, onChange)
  window.addEventListener('storage', onChange)
  return () => {
    window.removeEventListener(EVENT, onChange)
    window.removeEventListener('storage', onChange)
  }
}

export function usePreferences(): Preferences {
  return useSyncExternalStore(subscribe, current, current)
}

/**
 * The build this page runs: the commit the release scripts built from (vite.config.ts reads it with git at build time) and
 * the environment. `dev` when there was no git to read.
 */
export function buildInfo(): { commit: string; env: 'Beta' | 'Production' | 'Development' } {
  const commit = import.meta.env?.VITE_APP_COMMIT || 'dev'
  const env = import.meta.env?.VITE_FIXTURES === '1' || import.meta.env?.DEV ? 'Development' : import.meta.env?.VITE_BETA === '1' ? 'Beta' : 'Production'
  return { commit, env }
}
