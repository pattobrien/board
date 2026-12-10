// A page of a board's actors, as `GET /actors` lists them: for every backend that keeps its own list.
import { actorAbove } from '../contract/profiles.ts'
import { badRequest } from './errors.ts'

/** By handle, whatever its case, then by ID: handles aren't reserved, so several can share one. */
export const byHandle = (a: { id: string; handle: string }, b: { id: string; handle: string }) => {
  const [x, y] = [a.handle.toLowerCase(), b.handle.toLowerCase()]
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * A page's `next`: the ID of its last actor, as base64url of its UTF-16 code units. A sync names a
 * platform user by any ID it likes, and a `next` goes into the command the CLI prints to read on,
 * so it holds nothing a shell reads. Every ID reads back as it was, half a character (a lone
 * surrogate) included, which UTF-8 would replace, and none makes a `next` longer than `after` takes.
 */
function nextAfter(id: string): string {
  let bytes = ''
  for (let at = 0; at < id.length; at++) bytes += String.fromCharCode(id.charCodeAt(at) >> 8, id.charCodeAt(at) & 0xff)
  return btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** The ID a page's `next` holds, or null for anything else. */
function lastOf(next: string): string | null {
  let bytes: string
  try {
    bytes = atob(next.replaceAll('-', '+').replaceAll('_', '/'))
  } catch {
    return null
  }
  let id = ''
  for (let at = 0; at < bytes.length; at += 2) id += String.fromCharCode((bytes.charCodeAt(at) << 8) | bytes.charCodeAt(at + 1))
  return id
}

/**
 * A page of `actors`, as `GET /actors` lists them: by handle, those whose handle starts with
 * `prefix`, `limit` of them after the actor a page's `next` names. A profile under another is
 * listed only by a prefix that runs past the handle of the profile above it: `julian/claude/` lists
 * the profiles directly under claude, and `julian/` or none lists claude and not them. `named`
 * lists them at any depth: they were asked for by ID.
 */
export function actorsPage<T extends { id: string; handle: string }>(
  actors: readonly T[],
  query: { prefix?: string | undefined; after?: string | undefined; limit: number; named?: boolean },
): { actors: T[]; next: string | null } {
  const prefix = query.prefix?.toLowerCase()
  const listed = actors
    .filter((actor) => {
      const handle = actor.handle.toLowerCase()
      if (prefix !== undefined && !handle.startsWith(prefix)) return false
      if (query.named || actorAbove(actor.id) === null) return true
      // The handle above it is its own, a part shorter.
      return prefix !== undefined && prefix.length > handle.lastIndexOf('/')
    })
    .sort(byHandle)
  let from = 0
  if (query.after !== undefined) {
    const id = lastOf(query.after)
    const last = id === null ? undefined : actors.find((actor) => actor.id === id)
    if (!last) throw badRequest(`after: ${query.after} isn't where a page of actors ended: pass a page's next`, 'invalid_cursor')
    from = listed.findIndex((actor) => byHandle(actor, last) > 0)
    if (from === -1) from = listed.length
  }
  const page = listed.slice(from, from + query.limit)
  return { actors: page, next: listed.length > from + query.limit ? nextAfter(page.at(-1)!.id) : null }
}
