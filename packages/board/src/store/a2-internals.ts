// Ported from experimental-a2@0.24.0 (MIT): what its SQLite store shares with its other stores and doesn't export,
// from `src/errors.ts`, `src/session-clear.ts`, `src/store-codec.ts`, and `src/idempotent-replay.ts`.
import { A2Error } from 'experimental-a2'
import type { A2Store, AppendEvent, EventCause, StoredEvent } from 'experimental-a2/server'

export type StoredCursor = Awaited<ReturnType<A2Store['cursors']>>[number]

export type HeadEvent = Awaited<ReturnType<NonNullable<A2Store['deadLetters']>>>[number]

export type HeadRef = NonNullable<Parameters<A2Store['claimAvailable']>[0]['exclude']>[number]

export type StoreConsumer = NonNullable<Parameters<A2Store['claimAvailable']>[0]['consumers']>[number]

/** Reserved type of the marker a clear appends. */
export const CLEAR_EVENT_TYPE = 'a2.cleared'

export function sessionClearedError(message: string): A2Error {
  return new A2Error('SESSION_CLEARED', message)
}

/** A consumer write whose attempt no longer owns its triggering event. */
export function supersededAttemptError(
  sessionId: string,
  cause: { consumer?: string; index: number; attempt: number },
): A2Error {
  const of =
    cause.consumer === undefined ? '' : ` for consumer '${cause.consumer}'`
  return new A2Error(
    'SUPERSEDED_ATTEMPT',
    `attempt ${cause.attempt} no longer owns event ${cause.index}${of} in session '${sessionId}'`,
  )
}

/** A conditional append whose `ifLastIndex` is not the session's head. */
export function lastIndexMismatchError(
  sessionId: string,
  ifLastIndex: number,
  head: number,
): A2Error {
  return new A2Error(
    'LAST_INDEX_MISMATCH',
    `session '${sessionId}' is at index ${head}, not ${ifLastIndex}`,
    { details: { index: head } },
  )
}

/** A conditional append's condition and the head its store found. */
export type ConditionalHead = {
  sessionId: string
  ifLastIndex: number
  head: number
}

/**
 * A batch whose ids conflict with committed events. In a conditional append
 * whose head moved, the condition failed first, as when another writer's
 * batch took those ids, so the conflict reports the head instead.
 */
export function duplicateBatchError(
  message: string,
  conditional: ConditionalHead | undefined,
): A2Error {
  return conditional && conditional.head !== conditional.ifLastIndex
    ? lastIndexMismatchError(
        conditional.sessionId,
        conditional.ifLastIndex,
        conditional.head,
      )
    : new A2Error('PARTIAL_DUPLICATE_BATCH', message)
}

export const decodeReturnedEventIds = (value: unknown): string[] => {
  const decoded: unknown = typeof value === 'string' ? JSON.parse(value) : value
  if (
    !Array.isArray(decoded) ||
    decoded.some((eventId) => typeof eventId !== 'string')
  ) {
    throw new TypeError('stored event has invalid returned event ids')
  }
  return decoded
}

const positive = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) >= 1

/** A stored causal edge, from its JSON text or parsed value. */
export const decodeCause = (value: unknown): EventCause | null => {
  if (value === null || value === undefined) return null
  const decoded = (typeof value === 'string' ? JSON.parse(value) : value) as {
    consumer?: unknown
    lane?: unknown
    index?: unknown
    attempt?: unknown
    batchSize?: unknown
  }
  if (
    typeof decoded.consumer !== 'string' ||
    decoded.consumer.length === 0 ||
    (decoded.lane !== null && typeof decoded.lane !== 'string') ||
    !positive(decoded.index) ||
    !positive(decoded.attempt) ||
    (decoded.batchSize !== undefined && !positive(decoded.batchSize))
  ) {
    throw new TypeError('stored event has an invalid cause')
  }
  return {
    consumer: decoded.consumer,
    lane: decoded.lane,
    index: Number(decoded.index),
    attempt: Number(decoded.attempt),
    ...(decoded.batchSize === undefined
      ? {}
      : { batchSize: Number(decoded.batchSize) }),
  }
}

/** The key of a cursor within its consumer: its lane, or its one event. */
export const cursorKeyOf = (lane: string | null, index: number): string =>
  lane === null ? `#${index}` : `L${lane}`

/**
 * A log cursor a store doesn't hold, at `position` with nothing to run:
 * what `wakeLog` returns for a session with nothing after its latest clear,
 * where it writes nothing.
 */
export const idleLogCursor = (
  consumer: string,
  lane: string,
  position: number,
): StoredCursor => ({
  consumer,
  lane,
  position,
  head: null,
  firstClaimedAt: null,
  lastClaimedAt: null,
  attemptCount: 0,
  claimHolder: null,
  claimExpiresAt: null,
  failureCount: 0,
  lastFailedAt: null,
  lastFailedAttempt: null,
  lastError: null,
  failedAt: null,
})

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, candidate: unknown) => {
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate)
    ) {
      return candidate
    }
    return Object.fromEntries(
      Object.entries(candidate).toSorted(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    )
  }) ?? 'null'

export const idempotentReplay = (
  events: readonly AppendEvent[],
  existing: readonly StoredEvent[],
  conditional?: ConditionalHead,
): StoredEvent[] => {
  const byId = new Map(existing.map((event) => [event.id, event]))
  const ordered = events.map((event) =>
    event.id === undefined ? undefined : byId.get(event.id),
  )
  const firstIndex = ordered[0]?.index
  const batchSize = events[0]?.cause?.batchSize

  if (
    firstIndex === undefined ||
    (batchSize !== undefined && batchSize !== events.length) ||
    ordered.some((stored, index) => {
      const event = events[index]!
      return (
        stored === undefined ||
        stored.index !== firstIndex + index ||
        stored.type !== event.type ||
        stored.cause?.batchSize !== event.cause?.batchSize ||
        canonicalJson(stored.payload) !== canonicalJson(event.payload)
      )
    })
  ) {
    throw duplicateBatchError(
      'already-appended events do not match the retried batch',
      conditional,
    )
  }

  return ordered as StoredEvent[]
}
