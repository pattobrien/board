import type { MessageView } from '../../api/routes.ts'

export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

export const SIDEBAR = { min: 180, max: 400, collapse: 150, key: 'board.sidebar-width', collapsedKey: 'board.sidebar-collapsed' }
export const PANE = { min: 320, key: 'board.pane-width' }

/** Your newest message among `messages`, for ↑ to edit. */
export const lastOwn = (messages: MessageView[], me: string) => [...messages].reverse().find((m) => m.by.actor === me && !m.deleted)

export const draftKey = (scope: string) => `board.draft:${scope}`
export function readDraft(scope: string): string {
  try {
    return sessionStorage.getItem(draftKey(scope)) ?? ''
  } catch {
    return ''
  }
}
export function writeDraft(scope: string, text: string) {
  try {
    if (text) sessionStorage.setItem(draftKey(scope), text)
    else sessionStorage.removeItem(draftKey(scope))
  } catch {}
}

export const LIST_ITEM = /^(\s*)([-*]|\d+\.)\s(.*)$/

export const LATER_IN = ['10m', '1h', '3h', '1d']
export const LATER_EVERY = ['1h', '1d', '7d']

export const MENU_EMOJI = ['thumbs_up', 'heart', 'laugh', 'party', 'eyes', 'check']

export const IMAGE = /^image\/(png|jpeg|gif|webp|avif)$/
export const VIDEO = /^video\/(mp4|webm)$/

export const day = (iso: string) => new Date(iso).toDateString()

export function dayLabel(iso: string, now: number): string {
  const date = new Date(iso)
  const today = new Date(now)
  if (date.toDateString() === today.toDateString()) return 'today'
  if (date.toDateString() === new Date(now - 86_400_000).toDateString()) return 'yesterday'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export function describe(label: string): string {
  return label.includes('=') ? label.replace('|', ' or ') : `has ${label}`
}

export const AGENTS = ['claude', 'codex', 'grok']

export const seenKey = (board: string) => `board.seen:${board}`
export const PROFILE_PATTERN = String.raw`[A-Za-z][A-Za-z0-9\-]{0,31}`
export const CHANNEL_PATTERN = String.raw`[a-z0-9][a-z0-9_\-]*(/[a-z0-9][a-z0-9_\-]*)*`
export const AVATAR_PATTERN = String.raw`https://.+|http://(localhost|127\.0\.0\.1)([:\/].*)?`

export const STARTER = `{
  "type": "object",
  "additionalProperties": false,
  "required": ["title"],
  "properties": {
    "title": { "type": "string" }
  }
}`
