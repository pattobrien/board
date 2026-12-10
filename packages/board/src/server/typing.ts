import type { TypingView } from '../api/routes.ts'
import { sha256 } from '../client/ids.ts'

type Kept = TypingView & {
  /** When it ends unless its actor says so again, in ms. */
  until: number
  /** Its place among those who started, through every renewal: who started first is listed first. */
  since: number
}

/** Who's typing now, as `list` read it, and a way to wait for what it read to be out of date. */
export type TypingNow = {
  typing: TypingView[]
  /** Resolves once someone starts, stops, says something else, or gives themselves less time, when the next one's time runs out, after `ms`, or when `signal` aborts. */
  changed(ms: number, signal: AbortSignal): Promise<void>
}

/**
 * Who's typing on a board, kept in this process and nowhere else: never in the log, and gone with
 * the process. Each is one actor in one thread, until its time runs out or it posts there.
 */
export function typingState() {
  const kept = new Map<string, Kept>()
  /** Grows with each change a reader would see. Time running out isn't one: `changed` wakes for it. */
  let version = 0
  /** How many have started: two in the same millisecond still have an order. */
  let started = 0
  const waiting = new Set<() => void>()
  const keyOf = (thread: string, actor: string) => `${thread}\u001f${actor}`
  /** Whoever waits looks again: at the list, and at when the next one's time runs out. */
  const wake = () => {
    for (const done of [...waiting]) done()
  }
  const changed = () => {
    version++
    wake()
  }
  const expire = (now: number) => {
    for (const [key, entry] of kept) if (entry.until <= now) kept.delete(key)
  }

  return {
    /** `typing.actor` is typing in `typing.thread` for `lease` seconds from now, whatever time it had left. */
    start(typing: TypingView, lease: number): void {
      const now = Date.now()
      expire(now)
      const key = keyOf(typing.thread, typing.actor.id)
      const before = kept.get(key)
      const until = now + lease * 1000
      kept.set(key, { ...typing, until, since: before?.since ?? ++started })
      if (!before || before.status !== typing.status) changed()
      // The same, ending sooner than a reader waits for: the list is the one it has, and its wait is now too long.
      else if (until < before.until) wake()
    },

    /** `actor` posted in `thread`: it's no longer typing there. */
    posted(thread: string, actor: string): void {
      if (kept.delete(keyOf(thread, actor))) changed()
    },

    /** Everyone typing now, whoever started first first. */
    list(): TypingNow {
      expire(Date.now())
      const read = version
      const typing = [...kept.values()]
        .sort((a, b) => a.since - b.since)
        .map(({ until: _until, since: _since, ...view }) => view)
      return {
        typing,
        changed: (ms, signal) =>
          new Promise((resolve) => {
            if (version !== read || ms <= 0 || signal.aborted) return resolve()
            const now = Date.now()
            const next = Math.min(ms, ...[...kept.values()].map((entry) => entry.until - now))
            const done = () => {
              clearTimeout(timer)
              signal.removeEventListener('abort', done)
              waiting.delete(done)
              resolve()
            }
            const timer = setTimeout(done, Math.max(0, next))
            signal.addEventListener('abort', done, { once: true })
            waiting.add(done)
          }),
      }
    },
  }
}

/** The name of a list of who's typing: the same list has the same name, so a read after it waits for another. */
export const typingCursor = async (typing: readonly TypingView[]): Promise<string> => (await sha256(JSON.stringify(typing))).slice(0, 32)

/** Whether `channel` is the one `asked` names, or under it when `asked` ends in `/`: any channel when nothing's asked. */
export const typingIn = (asked: string | undefined, channel: string): boolean =>
  asked === undefined || (asked.endsWith('/') ? channel === asked.slice(0, -1) || channel.startsWith(asked) : channel === asked)
