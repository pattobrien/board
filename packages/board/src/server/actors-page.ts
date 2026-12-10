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

/** Actors in the order a list of them has, and where each one is in it: made once, a page of it costs what the page holds. */
export type ActorDirectory<T> = {
  readonly sorted: readonly T[]
  /** Each one's handle, lowercased, beside it. */
  readonly handles: readonly string[]
  /** Where an actor is in the order, by its ID. */
  readonly at: ReadonlyMap<string, number>
}

/** `actors` as a list of them is ordered: by handle, whatever its case, then by ID. */
export function actorDirectory<T extends { id: string; handle: string }>(actors: readonly T[]): ActorDirectory<T> {
  const keyed = actors.map((actor) => ({ actor, handle: actor.handle.toLowerCase() }))
  keyed.sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : a.actor.id < b.actor.id ? -1 : a.actor.id > b.actor.id ? 1 : 0))
  return { sorted: keyed.map(({ actor }) => actor), handles: keyed.map(({ handle }) => handle), at: new Map(keyed.map(({ actor }, index) => [actor.id, index])) }
}

/**
 * A page of a directory of actors, as `GET /actors` lists them: by handle, those whose handle starts
 * with `prefix`, `limit` of them after the actor a page's `next` names. A profile under another is
 * listed only by a prefix that runs past the handle of the profile above it: `julian/claude/` lists
 * the profiles directly under claude, and `julian/` or none lists claude and not them. `named`
 * lists them at any depth: they were asked for by ID. `shown` is who the reader sees: the rest are
 * passed over, and one of them is no page's last. A page reads on from where the one before it
 * ended, or from where its prefix starts, and no further than it holds.
 */
export function actorsPage<T extends { id: string; handle: string }>(
  directory: ActorDirectory<T>,
  query: { prefix?: string | undefined; after?: string | undefined; limit: number; named?: boolean; shown?: (actor: T) => boolean },
): { actors: T[]; next: string | null } {
  const { sorted, handles, at } = directory
  const prefix = query.prefix?.toLowerCase()
  const shown = query.shown ?? (() => true)
  let from = 0
  if (prefix !== undefined) {
    // Handles that start with a prefix are together in the order: the first is the first that isn't before it.
    let end = sorted.length
    while (from < end) {
      const middle = (from + end) >> 1
      if (handles[middle]! < prefix) from = middle + 1
      else end = middle
    }
  }
  if (query.after !== undefined) {
    const id = lastOf(query.after)
    const last = id === null ? undefined : at.get(id)
    if (last === undefined || !shown(sorted[last]!)) throw badRequest(`after: ${query.after} isn't where a page of actors ended: pass a page's next`, 'invalid_cursor')
    from = Math.max(from, last + 1)
  }
  const page: T[] = []
  for (let index = from; index < sorted.length; index++) {
    const handle = handles[index]!
    if (prefix !== undefined && !handle.startsWith(prefix)) break
    const actor = sorted[index]!
    // The handle above it is its own, a part shorter.
    if (!query.named && actorAbove(actor.id) !== null && !(prefix !== undefined && prefix.length > handle.lastIndexOf('/'))) continue
    if (!shown(actor)) continue
    if (page.length === query.limit) return { actors: page, next: nextAfter(page.at(-1)!.id) }
    page.push(actor)
  }
  return { actors: page, next: null }
}
