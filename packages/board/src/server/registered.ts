import { randomBytes } from 'node:crypto'
import { A2Error, idempotentId, reducer, type ContractEvent } from 'experimental-a2'
import type { BoardEventView, MatchView, MessageView } from '../api/routes.ts'
import { watchContract, type WatchEvents } from '../contract/contract.ts'
import type { Access } from './access.ts'
import { indexOf } from './feed.ts'

/**
 * Registered watchers' matches, as a queue per watcher and thread in their registrant's session
 * (`watch:@<principal>`): the registrant pulls a thread's oldest match, runs it, and acks it, and
 * the thread's next match waits until then. Nothing wakes it: it pulls on its own.
 */

/** Tries before a match is given up on, as a watcher's own runs are. */
export const MATCH_TRIES = 5
/** How long a pulled match is its puller's before someone may pull it again. */
export const LEASE_MS = 5 * 60_000
/** After an error, a match waits 1 second, doubling to 30. */
export const retryDelay = (attempts: number) => Math.min(30_000, 1000 * 2 ** (attempts - 1))

/** The queue a registrant's sync pulls: every event it delivers. Watcher IDs start with a letter, so none is this. */
export const SYNC_QUEUE = '@sync'
/** The queue of platform events a registrant pushed for sync key `key`. */
export const inboxQueue = (key: string) => `@inbox:${key}`

type Pending = {
  id: string
  /** A registered watcher's ID, `SYNC_QUEUE`, or an `inboxQueue`. */
  queue: string
  thread: string
  event: unknown
  /** Tries that ended without finishing: errors and leases that ran out. */
  attempts: number
  lease: { id: string; until: number } | null
  /** After an error, when it may be pulled again. */
  retryAt: number | null
}

export type QueueState = {
  /** `<watcher>\u001f<thread>` → match IDs, oldest first: only the first is ever handed out. */
  queues: Record<string, string[]>
  pending: Record<string, Pending>
}

const queueKey = (queue: string, thread: string) => `${queue}\u001f${thread}`

function remove(state: QueueState, id: string) {
  const found = state.pending[id]
  if (!found) return
  delete state.pending[id]
  const key = queueKey(found.queue, found.thread)
  const rest = (state.queues[key] ?? []).filter((queued) => queued !== id)
  if (rest.length > 0) state.queues[key] = rest
  else delete state.queues[key]
}

function foldQueue(state: QueueState, event: ContractEvent<WatchEvents>): QueueState {
  switch (event.type) {
    case 'watch.matched': {
      const { watcher, sync, inbox, thread } = event.payload
      const queue = watcher ?? (sync ? SYNC_QUEUE : inbox !== undefined ? inboxQueue(inbox) : undefined)
      // A config watcher's match runs in-process; only registered ones queue here.
      if (queue === undefined || state.pending[event.id]) return state
      state.pending[event.id] = { id: event.id, queue, thread, event: event.payload.event, attempts: 0, lease: null, retryAt: null }
      ;(state.queues[queueKey(queue, thread)] ??= []).push(event.id)
      return state
    }
    case 'watch.leased': {
      const found = state.pending[event.payload.matched]
      if (found && !found.lease) found.lease = { id: event.payload.lease, until: event.payload.until }
      return state
    }
    case 'watch.acked': {
      const found = state.pending[event.payload.matched]
      // An ack under a lease that's no longer the match's changes nothing.
      if (!found || found.lease?.id !== event.payload.lease) return state
      if (event.payload.error === undefined) {
        remove(state, found.id)
        return state
      }
      found.attempts += 1
      found.lease = null
      found.retryAt = event.payload.retryAt ?? null
      return state
    }
    case 'watch.expired': {
      const found = state.pending[event.payload.matched]
      if (!found || found.lease?.id !== event.payload.lease) return state
      found.attempts += 1
      found.lease = null
      return state
    }
    case 'watch.retry': {
      const found = state.pending[event.payload.matched]
      if (found) found.retryAt = null
      return state
    }
    case 'watch.failed':
    case 'watch.skipped':
      remove(state, event.payload.matched)
      return state
    // A log from before boards stopped waking registrants has their sweeps and wake-ups: nothing reads them now.
    default:
      return state
  }
}

export const queueReducer = reducer({
  contract: watchContract,
  name: 'board.watch-queue.v5',
  initialState: { queues: {}, pending: {} } as QueueState,
}).fold(foldQueue)

type WatchInput = { type: string; id?: string; payload: unknown }

/** The parts of an A2 session of the watch contract that the queue uses. */
export type QueueSession = {
  state(r: typeof queueReducer): Promise<{ state: QueueState }>
  append(...events: WatchInput[]): Promise<unknown>
}

const describe = (error: unknown) => ((error instanceof Error ? error.message : String(error)) || 'unknown error').slice(0, 500)

/**
 * Whether `access` may see `event` now: its message's channel, or every channel for none. Sync's
 * queue gets what its registrant may sync, since it speaks for platform users there.
 */
function readable(access: Access, event: unknown, queue: string) {
  const channel = (event as BoardEventView).message?.channel
  if (queue === SYNC_QUEUE) return channel === undefined ? access.everywhere('sync') : access.can('sync', channel)
  return channel === undefined ? access.readsAll : access.readable(channel)
}

/** The message a queued event is about, by its log index: none for an event about no message. */
const messageOf = (event: unknown): number | null => {
  const id = (event as BoardEventView).message?.id
  return id === undefined ? null : indexOf(id)
}

/**
 * A queued event with its message where it is `now`. A match keeps the event as it was made, with
 * the path its channel had then: after a rename the message is under another, and that path's
 * access is the one a pull answers to.
 */
function placed(event: unknown, now: ReadonlyMap<number, string>): unknown {
  const held = event as { type: string; payload?: Record<string, unknown>; message?: MessageView; before?: MessageView }
  const at = messageOf(event)
  const channel = at === null ? undefined : now.get(at)
  if (!held.message || channel === undefined || channel === held.message.channel) return event
  return {
    ...held,
    // A post's payload names its channel too.
    ...(held.type === 'message.posted' && held.payload ? { payload: { ...held.payload, channel } } : {}),
    message: { ...held.message, channel },
    ...(held.before ? { before: { ...held.before, channel } } : {}),
  }
}

/** How many queue heads a pull places at a time: the most one hands out. */
const PLACED_AT_ONCE = 50

/** An append that holds an event ID already in the log: another pull's lease. */
const taken = (error: unknown) => error instanceof A2Error && error.code === 'PARTIAL_DUPLICATE_BATCH'

/** Whether a match is free to pull now: no one holds it, and its wait after an error is over. A lease or wait whose time has passed counts as over. */
const free = (found: Pending, now: number) => !(found.lease && found.lease.until > now) && !(found.retryAt !== null && found.retryAt > now)

/** One item a pull leased: what was queued, and the lease its ack names. */
export type Leased = { id: string; queue: string; thread: string; event: unknown; lease: string; attempt: number }

/**
 * Hands out what the registrant's watchers and sync may run now: each queue's oldest match, if it's
 * free, leased to this pull. Each is checked where its message is now, which `channelsNow` says of
 * the messages a rename moved, and handed out with that channel. The inbox's queues are `pullInbox`'s.
 */
export async function pull(
  session: QueueSession,
  options: { access: Access; limit: number; now: number; channelsNow: (ids: readonly number[]) => Promise<ReadonlyMap<number, string>> },
): Promise<MatchView[]> {
  const leased = await lease(session, {
    ...options,
    queues: (queue) => !queue.startsWith('@inbox:'),
    async shown(heads) {
      const now = await options.channelsNow(heads.flatMap((head) => messageOf(head.event) ?? []))
      return (head) => {
        const event = placed(head.event, now)
        return readable(options.access, event, head.queue) ? { event } : null
      }
    },
  })
  return leased.map(({ id, queue, thread, lease, attempt, event }) => ({ id, watcher: queue, thread, lease, attempt, event: event as BoardEventView }))
}

/**
 * Hands out the platform events the registrant pushed for sync key `key`: each platform thread's
 * oldest, if it's free, while the registrant may still sync somewhere.
 */
export function pullInbox(session: QueueSession, key: string, options: { access: Access; limit: number; now: number }): Promise<Leased[]> {
  const queue = inboxQueue(key)
  return lease(session, { ...options, queues: (name) => name === queue, shown: async () => (head) => (options.access.anywhere('sync') ? { event: head.event } : null) })
}

/** For the queue heads a pull looks at, read together: each one's event as its registrant may have it now, or null once it can't. */
type Shown = (heads: readonly Pending[]) => Promise<(head: Pending) => { event: unknown } | null>

/**
 * Leases what's free in the queues `queues` picks: each one's oldest item, as `shown` says its
 * registrant may still have it. What the pull changes goes in one append, and one read after
 * tells which leases are this pull's: two pulls at once derive the same lease ID for a try, and
 * only one lands.
 */
async function lease(
  session: QueueSession,
  options: { limit: number; now: number; queues: (queue: string) => boolean; shown: Shown },
): Promise<Leased[]> {
  const { state } = await session.state(queueReducer)
  const events: WatchInput[] = []
  const offered: { head: Pending; event: unknown; lease: string; attempt: number }[] = []
  const heads = Object.values(state.queues)
    .map((ids) => state.pending[ids[0]!]!)
    .filter((head) => options.queues(head.queue) && free(head, options.now))
  // A stretch at a time, so a pull reads no further into a long backlog than it hands out.
  for (let from = 0; from < heads.length && offered.length < options.limit; from += PLACED_AT_ONCE) {
    const stretch = heads.slice(from, from + PLACED_AT_ONCE)
    const shown = await options.shown(stretch)
    for (const head of stretch) {
      if (offered.length >= options.limit) break
      let attempts = head.attempts
      if (head.lease) {
        // It ran out before a sweep said so: a try that didn't finish.
        events.push({ type: 'watch.expired', payload: { matched: head.id, lease: head.lease.id } })
        attempts += 1
        if (attempts >= MATCH_TRIES) {
          events.push(failure(head, `its lease ran out ${attempts} times`))
          continue
        }
      }
      const seen = shown(head)
      if (!seen) {
        events.push({ type: 'watch.skipped', payload: { matched: head.id, reason: "its registrant can't have it anymore" } })
        continue
      }
      const lease = randomBytes(16).toString('hex')
      events.push({
        type: 'watch.leased',
        id: await idempotentId('board-lease', head.id, String(attempts)),
        payload: { matched: head.id, lease, until: options.now + LEASE_MS },
      })
      offered.push({ head, event: seen.event, lease, attempt: attempts })
    }
  }
  if (events.length === 0) return []
  // Another pull leased one of these first: the rest land one at a time, and its lease stays.
  await session.append(...events).catch(async (error: unknown) => {
    if (!taken(error)) throw error
    for (const event of events) await session.append(event).catch((one: unknown) => { if (!taken(one)) throw one })
  })
  if (offered.length === 0) return []
  const { state: after } = await session.state(queueReducer)
  const handed = offered.filter(({ head, lease }) => after.pending[head.id]?.lease?.id === lease)
  return handed.map(({ head, event, lease, attempt }) => ({ id: head.id, queue: head.queue, thread: head.thread, lease, attempt, event }))
}

/** Records how a pulled match went: done, skipped, or an error that waits, then tries again. */
export async function ack(
  session: QueueSession,
  id: string,
  body: { lease: string; error?: string | undefined; skip?: boolean | undefined },
  options: { now: number },
): Promise<'acked' | 'stale' | 'gone'> {
  const { state } = await session.state(queueReducer)
  const found = state.pending[id]
  if (!found) return 'gone'
  if (found.lease?.id !== body.lease) return 'stale'
  if (body.skip) {
    await session.append({ type: 'watch.skipped', payload: { matched: id, reason: 'its board skipped it' } })
    return 'acked'
  }
  if (body.error === undefined) {
    await session.append({ type: 'watch.acked', payload: { matched: id, lease: body.lease } })
    return 'acked'
  }
  const attempts = found.attempts + 1
  if (attempts >= MATCH_TRIES) {
    await session.append({ type: 'watch.acked', payload: { matched: id, lease: body.lease, error: body.error } }, failure(found, body.error))
    return 'acked'
  }
  const retryAt = options.now + retryDelay(attempts)
  await session.append({ type: 'watch.acked', payload: { matched: id, lease: body.lease, error: body.error, retryAt } })
  return 'acked'
}

/** Gives up on a match: `watch.failed`, said in the logs too. */
function failure(found: Pending, error: string): WatchInput {
  console.error(`[board] a registrant's ${found.queue} gave up on an item after ${MATCH_TRIES} tries:`, error)
  return { type: 'watch.failed', payload: { matched: found.id, thread: found.thread, error: describe(error) } }
}
