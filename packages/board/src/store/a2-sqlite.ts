// Ported from experimental-a2@0.24.0 `src/store-sqlite.ts` (MIT): the same store, on a synchronous driver in place of `node:sqlite`.
import { A2Error } from 'experimental-a2'
import type { A2Store, AppendEvent, Clock, Event, EventCause, IdSource, StoredEvent } from 'experimental-a2/server'
import {
  CLEAR_EVENT_TYPE,
  cursorKeyOf,
  decodeCause,
  decodeReturnedEventIds,
  duplicateBatchError,
  idempotentReplay,
  idleLogCursor,
  lastIndexMismatchError,
  sessionClearedError,
  supersededAttemptError,
  type HeadEvent,
  type HeadRef,
  type StoreConsumer,
  type StoredCursor,
} from './a2-internals.ts'

export type SqliteValue = string | number | null

export type SqliteStatement<Row> = {
  get(...params: SqliteValue[]): Row | undefined
  all(...params: SqliteValue[]): Row[]
  run(...params: SqliteValue[]): { changes: number | bigint }
}

export type SqliteDriver = {
  exec(sql: string): void
  prepare<Row = never>(sql: string): SqliteStatement<Row>
  transaction<T>(fn: () => T): T
}

export type A2SqliteOptions = {
  clock?: Clock
  ids?: IdSource
}

const SYSTEM_CLOCK: Clock = {
  now: () => new Date(),
}

const RANDOM_IDS: IdSource = () => crypto.randomUUID()

/** The cursor layout; databases from before it are rejected, not migrated. */
const LAYOUT = 'cursors-1'

const SCHEMA = `
create table if not exists a2_meta (
  key   text not null primary key,
  value text not null
) strict;

create table if not exists a2_events (
  session_id   text    not null,
  idx          integer not null,
  event_type   text    not null,
  payload      text    not null,
  event_id     text    not null,
  created_at   integer not null,
  cause        text,
  primary key (session_id, idx)
) strict;

create unique index if not exists a2_events_session_event_id
  on a2_events (session_id, event_id);
drop index if exists a2_events_event_id;
create index if not exists a2_events_types on a2_events (session_id, event_type, idx);

create table if not exists a2_cursors (
  session_id   text    not null,
  consumer     text    not null,
  cursor_key   text    not null,
  lane         text,
  kind         text    not null,
  position     integer not null,
  head         integer,
  types        text,
  attempt_count integer not null default 0,
  first_claimed_at integer,
  last_claimed_at integer,
  claim_holder text,
  claim_expires_at integer,
  failure_count integer not null default 0,
  last_failed_at integer,
  last_failed_attempt integer,
  last_error   text,
  failed_at    integer,
  completed_idx integer,
  completed_attempt integer,
  returned_event_ids text,
  primary key (session_id, consumer, cursor_key)
) strict;

create index if not exists a2_cursors_heads
  on a2_cursors (session_id, head) where head is not null;

create table if not exists a2_lane_events (
  session_id   text    not null,
  consumer     text    not null,
  lane         text    not null,
  idx          integer not null,
  done         integer not null default 0,
  completed_attempt integer,
  returned_event_ids text,
  primary key (session_id, consumer, lane, idx)
) strict;

create table if not exists a2_snapshots (
  session_id   text    not null,
  reducer_name text    not null,
  up_to_index  integer not null,
  state        text    not null,
  updated_at   integer not null,
  primary key (session_id, reducer_name)
) strict;

create table if not exists a2_snapshot_history (
  session_id   text    not null,
  reducer_name text    not null,
  up_to_index  integer not null,
  state        text    not null,
  updated_at   integer not null,
  primary key (session_id, reducer_name, up_to_index)
) strict;

create table if not exists a2_snapshot_pins (
  session_id   text    not null,
  consumer     text    not null,
  cursor_key   text    not null,
  event_index  integer not null,
  reducer_name text    not null,
  up_to_index  integer not null,
  primary key (session_id, consumer, cursor_key, event_index, reducer_name, up_to_index)
) strict;

create index if not exists a2_snapshot_pins_checkpoint
  on a2_snapshot_pins (session_id, reducer_name, up_to_index);

create table if not exists a2_clears (
  session_id  text    not null primary key,
  clear_index integer not null
) strict;

create table if not exists a2_presence (
  ns          text    not null,
  participant text    not null,
  field       text    not null,
  value       text    not null,
  seen        integer not null,
  at          integer not null,
  expires_at  integer not null,
  primary key (ns, participant, field)
) strict;
`

const wrap = <T>(fn: () => T): T => {
  try {
    return fn()
  } catch (err) {
    if (err instanceof A2Error || err instanceof TypeError) throw err
    throw new A2Error('STORE_UNAVAILABLE', 'sqlite store operation failed', {
      cause: err,
    })
  }
}

const toDate = (ms: number | bigint | null): Date | null =>
  ms === null ? null : new Date(Number(ms))

const toNumber = (value: number | bigint | null): number | null =>
  value === null ? null : Number(value)

type EventRow = {
  session_id: string
  idx: number | bigint
  event_type: string
  payload: string
  event_id: string
  created_at: number | bigint
  cause: string | null
}

type CursorRow = {
  session_id: string
  consumer: string
  cursor_key: string
  lane: string | null
  kind: 'log' | 'lane' | 'event'
  position: number | bigint
  head: number | bigint | null
  types: string | null
  attempt_count: number | bigint
  first_claimed_at: number | bigint | null
  last_claimed_at: number | bigint | null
  claim_holder: string | null
  claim_expires_at: number | bigint | null
  failure_count: number | bigint
  last_failed_at: number | bigint | null
  last_failed_attempt: number | bigint | null
  last_error: string | null
  failed_at: number | bigint | null
  completed_idx: number | bigint | null
  completed_attempt: number | bigint | null
  returned_event_ids: string | null
}

/** A cursor joined with its head event's columns, prefixed `e_`. */
type HeadRow = CursorRow & {
  e_idx: number | bigint
  e_event_type: string
  e_payload: string
  e_event_id: string
  e_created_at: number | bigint
  e_cause: string | null
}

const toStored = (row: EventRow): StoredEvent => ({
  id: row.event_id,
  type: row.event_type,
  payload: JSON.parse(row.payload),
  index: Number(row.idx),
  sessionId: row.session_id,
  createdAt: new Date(Number(row.created_at)),
  cause: decodeCause(row.cause),
})

const toEvent = (row: EventRow): Event => ({
  id: row.event_id,
  type: row.event_type,
  payload: JSON.parse(row.payload),
  index: Number(row.idx),
  sessionId: row.session_id,
  createdAt: new Date(Number(row.created_at)),
})

const toCursor = (row: CursorRow): StoredCursor => ({
  consumer: row.consumer,
  lane: row.lane,
  position: Number(row.position),
  head: toNumber(row.head),
  firstClaimedAt: toDate(row.first_claimed_at),
  lastClaimedAt: toDate(row.last_claimed_at),
  attemptCount: Number(row.attempt_count),
  claimHolder: row.claim_holder,
  claimExpiresAt: toDate(row.claim_expires_at),
  failureCount: Number(row.failure_count),
  lastFailedAt: toDate(row.last_failed_at),
  lastFailedAttempt: toNumber(row.last_failed_attempt),
  lastError: row.last_error,
  failedAt: toDate(row.failed_at),
})

const toHead = (row: HeadRow): HeadEvent => {
  const { position: _position, head: _head, ...dispatch } = toCursor(row)
  return {
    ...toStored({
      session_id: row.session_id,
      idx: row.e_idx,
      event_type: row.e_event_type,
      payload: row.e_payload,
      event_id: row.e_event_id,
      created_at: row.e_created_at,
      cause: row.e_cause,
    }),
    ...dispatch,
  }
}

type PresenceDbRow = {
  participant: string
  field: string
  value: string
  seen: number | bigint
  at: number | bigint
  expires_at: number | bigint
}

type StateReadRow = Partial<EventRow> & {
  row_kind: 'snapshot' | 'event'
  clear_index: number | bigint | null
  head_index: number | bigint | null
  snapshot_index: number | bigint | null
  snapshot_state: string | null
}

type SnapshotHeadRow = {
  up_to_index: number | bigint
  state: string
  updated_at: number | bigint
}

const RECLAIM_BATCH = 256

/** The head columns every claim, dead letter, and listing joins in. */
const HEAD_SELECT = `
  select cursor.*,
         event.idx as e_idx, event.event_type as e_event_type,
         event.payload as e_payload, event.event_id as e_event_id,
         event.created_at as e_created_at, event.cause as e_cause
    from a2_cursors cursor
    join a2_events event
      on event.session_id = cursor.session_id and event.idx = cursor.head`

/** A fresh head's dispatch columns, for `set` clauses. */
const FRESH_DISPATCH = `
  attempt_count = 0, first_claimed_at = null, last_claimed_at = null,
  claim_holder = null, claim_expires_at = null, failure_count = 0,
  last_failed_at = null, last_failed_attempt = null, last_error = null,
  failed_at = null`

const placeholders = (count: number): string =>
  Array.from({ length: count }, () => '?').join(', ')

const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

export function a2Sqlite(db: SqliteDriver, options: A2SqliteOptions = {}): A2Store {
  const clock = options.clock ?? SYSTEM_CLOCK
  const generateId = options.ids ?? RANDOM_IDS

  db.exec(SCHEMA)
  db.prepare(
    "insert into a2_meta (key, value) values ('layout', ?) on conflict (key) do nothing",
  ).run(LAYOUT)

  const insertEvent = db.prepare(
    `insert into a2_events
       (session_id, idx, event_type, payload, event_id, created_at, cause)
     values (?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectHead = db.prepare<{ max: number | bigint }>(
    'select coalesce(max(idx), 0) as max from a2_events where session_id = ?',
  )
  const headOf = (sessionId: string): number =>
    Number(selectHead.get(sessionId)?.max ?? 0)
  const selectEvent = db.prepare<Record<string, unknown>>(
    'select 1 from a2_events where session_id = ? and idx = ?',
  )
  const selectCursor = db.prepare<CursorRow>(
    'select * from a2_cursors where session_id = ? and consumer = ? and cursor_key = ?',
  )
  const cursorOf = (sessionId: string, ref: HeadRef): CursorRow | undefined =>
    selectCursor.get(sessionId, ref.consumer, cursorKeyOf(ref.lane, ref.index))
  const insertEventCursor = db.prepare(
    `insert into a2_cursors
       (session_id, consumer, cursor_key, lane, kind, position, head)
     values (?, ?, ?, null, 'event', ?, ?)`,
  )
  const insertLaneEvent = db.prepare(
    `insert into a2_lane_events (session_id, consumer, lane, idx)
     values (?, ?, ?, ?)`,
  )
  // A lane cursor whose head lies at or below the clear marker is idle: the
  // marker superseded everything it had queued.
  const queueLaneHead = db.prepare(
    `insert into a2_cursors
       (session_id, consumer, cursor_key, lane, kind, position, head)
     values (?, ?, ?, ?, 'lane', ?, ?)
     on conflict (session_id, consumer, cursor_key) do update set
       head = excluded.head,
       position = max(a2_cursors.position, excluded.position),
       ${FRESH_DISPATCH}
     where a2_cursors.head is null or a2_cursors.head <= excluded.position`,
  )
  const openLogCursor = db.prepare(
    `insert into a2_cursors
       (session_id, consumer, cursor_key, lane, kind, position, head, types)
     values (?, ?, ?, ?, 'log', ?, ?, ?)`,
  )
  const wakeLogCursor = db.prepare(
    `update a2_cursors set types = ?, head = ?
      where session_id = ? and consumer = ? and cursor_key = ?`,
  )
  const refreshTypes = db.prepare(
    `update a2_cursors set types = ?
      where session_id = ? and consumer = ? and kind = 'log'
        and types is not ?`,
  )
  const nextLogHeadAll = db.prepare<{ next: number | bigint | null }>(
    `select min(idx) as next from a2_events
      where session_id = ? and idx > ? and event_type != ?`,
  )
  const nextLogHeadOf = db.prepare<{ next: number | bigint | null }>(
    `select min(idx) as next from a2_events
      where session_id = ? and idx > ? and event_type != ?
        and event_type in (select value from json_each(?))`,
  )
  const nextLogHead = (
    sessionId: string,
    after: number,
    types: string | null,
  ): number | null =>
    toNumber(
      (types === null
        ? nextLogHeadAll.get(sessionId, after, CLEAR_EVENT_TYPE)
        : nextLogHeadOf.get(sessionId, after, CLEAR_EVENT_TYPE, types)
      )?.next ?? null,
    )
  const nextLaneHead = db.prepare<{ next: number | bigint | null }>(
    `select min(idx) as next from a2_lane_events
      where session_id = ? and consumer = ? and lane = ? and done = 0
        and idx > ?`,
  )
  const selectLaneEvent = db.prepare<{
    completed_attempt: number | bigint | null
    returned_event_ids: string | null
  }>(
    `select completed_attempt, returned_event_ids from a2_lane_events
      where session_id = ? and consumer = ? and lane = ? and idx = ?`,
  )
  const finishLaneEvent = db.prepare(
    `update a2_lane_events
        set done = 1, completed_attempt = ?, returned_event_ids = ?
      where session_id = ? and consumer = ? and lane = ? and idx = ?`,
  )
  const moveCursor = db.prepare(
    `update a2_cursors set position = ?, head = ?, ${FRESH_DISPATCH}
      where session_id = ? and consumer = ? and cursor_key = ?`,
  )
  const recordCompletion = db.prepare(
    `update a2_cursors
        set completed_idx = ?, completed_attempt = ?, returned_event_ids = ?
      where session_id = ? and consumer = ? and cursor_key = ?`,
  )
  // A JSON null value is a tombstone: a delete's `at`, kept until it
  // expires so an older set arriving after it still loses.
  const upsertPresence = db.prepare(
    `insert into a2_presence (ns, participant, field, value, seen, at, expires_at)
     values (?, ?, ?, ?, ?, ?, ?)
     on conflict (ns, participant, field) do update set
       value = excluded.value,
       seen = excluded.seen,
       at = excluded.at,
       expires_at = excluded.expires_at
     where a2_presence.at <= excluded.at or a2_presence.expires_at <= ?`,
  )
  const sweepPresence = db.prepare(
    'delete from a2_presence where ns = ? and expires_at <= ?',
  )
  const selectPresence = db.prepare<PresenceDbRow>(
    `select participant, field, value, seen, at, expires_at
       from a2_presence
      where ns = ? and expires_at > ? and value != 'null'
      order by participant, field`,
  )
  const selectByIds = (count: number) =>
    db.prepare<EventRow>(
      `select * from a2_events
        where session_id = ? and event_id in (${placeholders(count)})
        order by idx`,
    )

  const selectClearIndex = db.prepare<{ clear_index: number | bigint }>(
    'select clear_index from a2_clears where session_id = ?',
  )
  const clearIndexOf = (sessionId: string): number =>
    Number(selectClearIndex.get(sessionId)?.clear_index ?? 0)
  const deleteEventById = db.prepare(
    'delete from a2_events where session_id = ? and event_id = ?',
  )

  /** Served consumers as a SQL condition on `cursor.consumer`. */
  const servedClause = (
    consumers: readonly StoreConsumer[] | undefined,
  ): { sql: string; params: string[] } =>
    consumers === undefined
      ? { sql: '', params: [] }
      : consumers.length === 0
        ? { sql: 'and 0', params: [] }
        : {
            sql: `and cursor.consumer in (${placeholders(consumers.length)})`,
            params: consumers.map((consumer) => consumer.name),
          }

  const hasPending = (
    sessionId: string,
    clearIndex: number,
    consumers: readonly StoreConsumer[] | undefined,
  ): boolean => {
    const served = servedClause(consumers)
    return (
      db
        .prepare<Record<string, unknown>>(
          `select 1 from a2_cursors cursor
            where cursor.session_id = ? and cursor.head > ?
              and cursor.failed_at is null ${served.sql}
            limit 1`,
        )
        .get(sessionId, clearIndex, ...served.params) !== undefined
    )
  }

  /**
   * The session's rows owning `ids`. Rows below its clear marker do not
   * own their ids: they are deleted here so the ids can be reused.
   */
  const liveOwnersOf = (
    sessionId: string,
    clearIndex: number,
    ids: readonly string[],
  ): EventRow[] => {
    if (ids.length === 0) return []
    const rows = selectByIds(ids.length).all(sessionId, ...ids)
    return rows.filter((row) => {
      if (Number(row.idx) >= clearIndex) return true
      deleteEventById.run(sessionId, row.event_id)
      return false
    })
  }

  /** The attempt-currency fence shared by consumer appends and clears. */
  const assertCurrentCause = ({
    sessionId,
    cause,
    clearIndex,
  }: {
    sessionId: string
    cause: EventCause
    clearIndex: number
  }): void => {
    if (cause.index <= clearIndex)
      throw supersededAttemptError(sessionId, cause)
    const cursor = cursorOf(sessionId, cause)
    if (
      !cursor ||
      toNumber(cursor.head) !== cause.index ||
      Number(cursor.attempt_count) !== cause.attempt ||
      cursor.failed_at !== null
    ) {
      throw supersededAttemptError(sessionId, cause)
    }
  }

  const tx = <T>(fn: () => T): T => db.transaction(fn)

  const waiters = new Map<string, Set<() => void>>()
  const notify = (sessionId: string): void => {
    for (const appended of waiters.get(sessionId) ?? []) appended()
  }

  /** A finished or dead head's snapshot pins, and history no pin keeps. */
  const releasePins = (
    sessionId: string,
    consumer: string,
    cursorKey: string,
    index: number,
  ): void => {
    db.prepare(
      `delete from a2_snapshot_pins
        where session_id = ? and consumer = ? and cursor_key = ? and event_index = ?`,
    ).run(sessionId, consumer, cursorKey, index)
    db.prepare(
      `delete from a2_snapshot_history
        where session_id = ?
          and not exists (
            select 1 from a2_snapshot_pins pin
             where pin.session_id = a2_snapshot_history.session_id
               and pin.reducer_name = a2_snapshot_history.reducer_name
               and pin.up_to_index = a2_snapshot_history.up_to_index
          )`,
    ).run(sessionId)
  }

  /** Moves a cursor past its head; the next head starts fresh. */
  const advance = (sessionId: string, cursor: CursorRow): void => {
    const done = Number(cursor.head)
    releasePins(sessionId, cursor.consumer, cursor.cursor_key, done)
    let next: number | null
    if (cursor.kind === 'event') {
      next = null
    } else if (cursor.kind === 'lane') {
      next = toNumber(
        nextLaneHead.get(
          sessionId,
          cursor.consumer,
          cursor.lane,
          Math.max(done, clearIndexOf(sessionId)),
        )?.next ?? null,
      )
    } else {
      const current = selectCursor.get(
        sessionId,
        cursor.consumer,
        cursor.cursor_key,
      )
      next = nextLogHead(sessionId, done, current?.types ?? null)
    }
    moveCursor.run(done, next, sessionId, cursor.consumer, cursor.cursor_key)
  }

  /**
   * Brings a log consumer's cursor up to date and records its types. A
   * missing cursor opens at the clear marker with `backfill`, otherwise at
   * `base`; an idle one takes the next event of its types after its
   * position; one with a head keeps it, claim and all. Returns its key.
   */
  const wakeLogAt = ({
    sessionId,
    consumer,
    log,
    base,
    clearIndex,
  }: {
    sessionId: string
    consumer: string
    log: NonNullable<StoreConsumer['log']>
    base: number
    clearIndex: number
  }): string => {
    const types = log.types === null ? null : JSON.stringify(log.types)
    const key = cursorKeyOf(log.lane, 0)
    const existing = selectCursor.get(sessionId, consumer, key)
    if (existing) {
      wakeLogCursor.run(
        types,
        existing.head === null
          ? // A deployment that doesn't serve this consumer may have
            // appended events it takes since it went idle.
            nextLogHead(sessionId, Number(existing.position), types)
          : Number(existing.head),
        sessionId,
        consumer,
        key,
      )
      return key
    }
    const position = log.backfill ? clearIndex : base
    openLogCursor.run(
      sessionId,
      consumer,
      key,
      log.lane,
      position,
      nextLogHead(sessionId, position, types),
      types,
    )
    return key
  }

  /** Starts the cursor work an inserted batch carries. */
  const enqueue = ({
    sessionId,
    events,
    base,
    clearIndex,
    consumers,
  }: {
    sessionId: string
    events: readonly AppendEvent[]
    base: number
    clearIndex: number
    consumers: readonly StoreConsumer[] | undefined
  }): void => {
    events.forEach((event, offset) => {
      const index = base + 1 + offset
      for (const target of event.targets ?? []) {
        if (target.lane === null) {
          insertEventCursor.run(
            sessionId,
            target.consumer,
            cursorKeyOf(null, index),
            index - 1,
            index,
          )
          continue
        }
        insertLaneEvent.run(sessionId, target.consumer, target.lane, index)
        queueLaneHead.run(
          sessionId,
          target.consumer,
          cursorKeyOf(target.lane, index),
          target.lane,
          clearIndex,
          index,
        )
      }
    })
    // The batch is inserted already, so a cursor it wakes finds the batch's
    // first event of its types, or an earlier one.
    for (const consumer of consumers ?? []) {
      const log = consumer.log
      if (!log) continue
      const carries = events.some(
        (event) =>
          event.type !== CLEAR_EVENT_TYPE &&
          (log.types === null || log.types.includes(event.type)),
      )
      if (!carries) continue
      wakeLogAt({ sessionId, consumer: consumer.name, log, base, clearIndex })
    }
  }

  const refreshLogTypes = (
    sessionId: string,
    consumers: readonly StoreConsumer[] | undefined,
  ): void => {
    for (const consumer of consumers ?? []) {
      if (!consumer.log) continue
      const types =
        consumer.log.types === null ? null : JSON.stringify(consumer.log.types)
      refreshTypes.run(types, sessionId, consumer.name, types)
    }
  }

  const insertBatch = ({
    sessionId,
    events,
    clearIndex,
    consumers,
    cause,
  }: {
    sessionId: string
    events: readonly AppendEvent[]
    clearIndex: number
    consumers: readonly StoreConsumer[] | undefined
    cause?: EventCause
  }): StoredEvent[] => {
    const base = headOf(sessionId)
    const now = clock.now().getTime()
    const inserted = events.map((event, offset): StoredEvent => {
      const id = event.id ?? generateId()
      const index = base + 1 + offset
      const eventCause = cause ?? event.cause ?? null
      insertEvent.run(
        sessionId,
        index,
        event.type,
        JSON.stringify(event.payload) ?? 'null',
        id,
        now,
        eventCause ? JSON.stringify(eventCause) : null,
      )
      return {
        id,
        type: event.type,
        payload: structuredClone(event.payload),
        index,
        sessionId,
        createdAt: new Date(now),
        cause: eventCause ? { ...eventCause } : null,
      }
    })
    enqueue({ sessionId, events, base, clearIndex, consumers })
    notify(sessionId)
    return inserted
  }

  return {
    async append(sessionId, events, appendOptions) {
      const consumers = appendOptions?.consumers
      if (events.length === 0) {
        return wrap(() => ({
          events: [],
          hasPending: hasPending(sessionId, clearIndexOf(sessionId), consumers),
        }))
      }
      return wrap(() =>
        tx(() => {
          const clearIndex = clearIndexOf(sessionId)
          const suppliedIds = events.flatMap((e) =>
            e.id === undefined ? [] : [e.id],
          )
          if (new Set(suppliedIds).size !== suppliedIds.length) {
            throw new A2Error(
              'PARTIAL_DUPLICATE_BATCH',
              'batch contains the same event id more than once',
            )
          }
          const ifLastIndex = appendOptions?.ifLastIndex
          const conditional =
            ifLastIndex === undefined
              ? undefined
              : { sessionId, ifLastIndex, head: headOf(sessionId) }
          if (suppliedIds.length > 0) {
            const existing = liveOwnersOf(sessionId, clearIndex, suppliedIds)
            if (existing.length > 0) {
              if (existing.length === events.length) {
                return {
                  events: idempotentReplay(
                    events,
                    existing.map(toStored),
                    conditional,
                  ),
                  hasPending: hasPending(sessionId, clearIndex, consumers),
                }
              }
              throw duplicateBatchError(
                `batch mixes ${existing.length} already-appended and ${events.length - existing.length} fresh events`,
                conditional,
              )
            }
          }

          const originIndex = appendOptions?.originIndex
          if (originIndex !== undefined && originIndex <= clearIndex) {
            throw sessionClearedError(
              `scheduled work from event ${originIndex} was cleared in session '${sessionId}'`,
            )
          }
          // Attempt-currency fence: a fresh consumer append commits only
          // while its causal attempt still owns the cursor's head
          // (store.ts `append`). `begin immediate` serializes this read
          // against a concurrent claim.
          for (const e of events) {
            if (e.cause)
              assertCurrentCause({ sessionId, cause: e.cause, clearIndex })
          }
          if (conditional && conditional.head !== conditional.ifLastIndex) {
            throw lastIndexMismatchError(
              sessionId,
              conditional.ifLastIndex,
              conditional.head,
            )
          }

          const inserted = insertBatch({
            sessionId,
            events,
            clearIndex,
            consumers,
          })
          return {
            events: inserted,
            hasPending: hasPending(sessionId, clearIndex, consumers),
          }
        }),
      )
    },

    async wakeLog({ sessionId, consumer }) {
      return wrap(() => {
        // Nothing after the latest clear: a missing cursor stays missing,
        // and nothing takes the write lock.
        const { lane } = consumer.log
        const marker = clearIndexOf(sessionId)
        if (
          headOf(sessionId) === marker &&
          !selectCursor.get(sessionId, consumer.name, cursorKeyOf(lane, 0))
        ) {
          return {
            cursor: idleLogCursor(consumer.name, lane, marker),
            head: marker,
          }
        }
        return tx(() => {
          const head = headOf(sessionId)
          const key = wakeLogAt({
            sessionId,
            consumer: consumer.name,
            log: consumer.log,
            base: head,
            clearIndex: clearIndexOf(sessionId),
          })
          const cursor = selectCursor.get(sessionId, consumer.name, key)
          if (!cursor) {
            throw new TypeError(
              `no cursor for consumer '${consumer.name}' in session '${sessionId}'`,
            )
          }
          return { cursor: toCursor(cursor), head }
        })
      })
    },

    async cursors(sessionId) {
      return wrap(() => {
        const clearIndex = clearIndexOf(sessionId)
        const rows = db
          .prepare<CursorRow>(
            `select * from a2_cursors
              where session_id = ?
                and (
                  kind = 'log'
                  or head > ?
                  or (kind = 'lane' and head is null and position > ?)
                )
              order by consumer, lane is null, lane, head`,
          )
          .all(sessionId, clearIndex, clearIndex)
        return rows.map(toCursor)
      })
    },

    async read(sessionId, opts) {
      return wrap(() => {
        // Reads start at the latest clear marker.
        const conditions = [
          'session_id = ?',
          'idx >= coalesce((select clear_index from a2_clears where session_id = ?), 0)',
        ]
        const params: (string | number)[] = [sessionId, sessionId]
        if (opts?.afterIndex !== undefined) {
          conditions.push('idx > ?')
          params.push(opts.afterIndex)
        }
        if (opts?.throughIndex !== undefined) {
          conditions.push('idx <= ?')
          params.push(opts.throughIndex)
        }
        const rows = db
          .prepare<EventRow>(
            `select * from a2_events where ${conditions.join(' and ')} order by idx`,
          )
          .all(...params)
        return rows.map(toStored)
      })
    },

    async claimAvailable({
      sessionId,
      holder,
      ttlMs,
      expiresAtMs,
      exclude = [],
      consumers,
      maxFailures,
      through,
    }) {
      return wrap(() =>
        tx(() => {
          refreshLogTypes(sessionId, consumers)
          const now = clock.now().getTime()
          const expiresAt = expiresAtMs ?? now + ttlMs
          const clearIndex = clearIndexOf(sessionId)
          const served = servedClause(consumers)
          const excludedKeys = exclude.map(
            (ref) => `${ref.consumer}\u0000${cursorKeyOf(ref.lane, ref.index)}`,
          )
          const exclusion =
            excludedKeys.length === 0
              ? ''
              : `and cursor.consumer || char(0) || cursor.cursor_key
                     not in (${placeholders(excludedKeys.length)})`
          const bounded = through === undefined ? '' : 'and cursor.head <= ?'
          const filter = `
            where cursor.session_id = ?
              and cursor.head > ?
              and cursor.failed_at is null
              ${bounded}
              ${served.sql}
              ${exclusion}`
          const params = [
            sessionId,
            clearIndex,
            ...(through === undefined ? [] : [through]),
            ...served.params,
            ...excludedKeys,
            now,
          ]
          const eligible = db
            .prepare<
              Pick<
                CursorRow,
                'consumer' | 'cursor_key' | 'claim_holder' | 'failure_count'
              >
            >(
              `select cursor.consumer, cursor.cursor_key,
                      cursor.claim_holder, cursor.failure_count
                 from a2_cursors cursor
                ${filter}
                  and (cursor.claim_expires_at is null
                       or cursor.claim_expires_at <= ?)
                order by cursor.head, cursor.consumer`,
            )
            .all(...params)
          if (eligible.length > 0) {
            const claimHead = db.prepare(
              `update a2_cursors set
                 attempt_count = attempt_count + 1,
                 failure_count = failure_count
                   + case when claim_holder is null then 0 else 1 end,
                 first_claimed_at = coalesce(first_claimed_at, ?),
                 last_claimed_at = ?,
                 claim_holder = ?,
                 claim_expires_at = ?
               where session_id = ? and consumer = ? and cursor_key = ?`,
            )
            // Advancing the attempt fences the lapsed one; nothing runs.
            const deadLetterHead = db.prepare(
              `update a2_cursors set
                 attempt_count = attempt_count + 1,
                 failure_count = failure_count + 1,
                 failed_at = ?,
                 claim_holder = null,
                 claim_expires_at = null
               where session_id = ? and consumer = ? and cursor_key = ?`,
            )
            const selectHeadRow = db.prepare<HeadRow>(
              `${HEAD_SELECT}
                where cursor.session_id = ? and cursor.consumer = ?
                  and cursor.cursor_key = ?`,
            )
            const events = eligible.map((row) => {
              // A lapsed claim's takeover that spends the last failed attempt.
              const exhausted =
                row.claim_holder !== null &&
                maxFailures !== undefined &&
                Number(row.failure_count) + 1 >= maxFailures
              if (exhausted) {
                deadLetterHead.run(now, sessionId, row.consumer, row.cursor_key)
              } else {
                claimHead.run(
                  now,
                  now,
                  holder,
                  expiresAt,
                  sessionId,
                  row.consumer,
                  row.cursor_key,
                )
              }
              const head = selectHeadRow.get(
                sessionId,
                row.consumer,
                row.cursor_key,
              )
              if (!head) {
                throw new TypeError(
                  `no head for consumer '${row.consumer}' in session '${sessionId}'`,
                )
              }
              const claimed = toHead(head)
              if (exhausted) {
                releasePins(
                  sessionId,
                  row.consumer,
                  row.cursor_key,
                  claimed.index,
                )
              }
              if (clearIndex > 0) claimed.clearIndex = clearIndex
              return claimed
            })
            return { outcome: 'claimed', events, head: headOf(sessionId) }
          }

          const active = db
            .prepare<{ retry_at: number | bigint | null }>(
              `select min(cursor.claim_expires_at) as retry_at
                 from a2_cursors cursor
                ${filter}
                  and cursor.claim_expires_at > ?`,
            )
            .get(...params)
          const retryAt = active?.retry_at ?? null
          return retryAt === null
            ? { outcome: 'settled' }
            : { outcome: 'busy', retryAt: new Date(Number(retryAt)) }
        }),
      )
    },

    async renewClaims({ sessionId, holder, claims, ttlMs, expiresAtMs }) {
      if (claims.length === 0) return { renewed: [], superseded: [] }
      return wrap(() =>
        tx(() => {
          const now = clock.now().getTime()
          const expiresAt = expiresAtMs ?? now + ttlMs
          const renewed: HeadRef[] = []
          const superseded: HeadRef[] = []
          const extend = db.prepare(
            `update a2_cursors set claim_expires_at = ?
              where session_id = ? and consumer = ? and cursor_key = ?
                and head = ?
                and attempt_count = ?
                and failed_at is null
                and claim_holder = ?
                and claim_expires_at > ?`,
          )
          const clearIndex = clearIndexOf(sessionId)
          const ordered = claims.toSorted(
            (a, b) => a.index - b.index || compareText(a.consumer, b.consumer),
          )
          for (const { attempt, ...ref } of ordered) {
            if (ref.index <= clearIndex) {
              superseded.push(ref)
              continue
            }
            const cursor = cursorOf(sessionId, ref)
            if (!cursor) continue
            const head = toNumber(cursor.head)
            // An event the cursor has not reached yet holds no claim to renew.
            if (head !== ref.index && Number(cursor.position) < ref.index)
              continue
            if (head !== ref.index || Number(cursor.attempt_count) > attempt) {
              superseded.push(ref)
              continue
            }
            const updated = extend.run(
              expiresAt,
              sessionId,
              ref.consumer,
              cursor.cursor_key,
              ref.index,
              attempt,
              holder,
              now,
            )
            if (Number(updated.changes) === 1) renewed.push(ref)
          }
          return { renewed, superseded }
        }),
      )
    },

    async completeAttempt({
      sessionId,
      consumer,
      lane,
      index,
      attempt,
      events,
      consumers,
    }) {
      return wrap(() =>
        tx(() => {
          const clearIndex = clearIndexOf(sessionId)
          if (index <= clearIndex) return { outcome: 'superseded' }
          const cursor = cursorOf(sessionId, { consumer, lane, index })
          if (!cursor) {
            if (!selectEvent.get(sessionId, index)) {
              throw new TypeError(
                `no event at index ${index} in session '${sessionId}'`,
              )
            }
            return { outcome: 'superseded' }
          }
          refreshLogTypes(sessionId, consumers)
          const ids = events.map((event) => event.id)
          if (new Set(ids).size !== ids.length) {
            throw new A2Error(
              'PARTIAL_DUPLICATE_BATCH',
              'returned event batch contains the same event id more than once',
            )
          }

          if (toNumber(cursor.head) !== index) {
            let completion:
              { attempt: number | null; ids: string | null } | undefined
            if (cursor.kind === 'lane') {
              const row = selectLaneEvent.get(sessionId, consumer, lane, index)
              completion = row && {
                attempt: toNumber(row.completed_attempt),
                ids: row.returned_event_ids,
              }
            } else if (toNumber(cursor.completed_idx) === index) {
              completion = {
                attempt: toNumber(cursor.completed_attempt),
                ids: cursor.returned_event_ids,
              }
            }
            if (!completion || completion.attempt !== attempt) {
              return { outcome: 'superseded' }
            }
            const returnedIds =
              completion.ids === null
                ? null
                : decodeReturnedEventIds(completion.ids)
            if (
              returnedIds === null ||
              returnedIds.length !== ids.length ||
              returnedIds.some((id, offset) => id !== ids[offset])
            ) {
              throw new A2Error(
                'PARTIAL_DUPLICATE_BATCH',
                'completed attempt does not match the returned event batch',
              )
            }
            const existing =
              ids.length === 0
                ? []
                : selectByIds(ids.length).all(sessionId, ...ids)
            const byId = new Map(existing.map((row) => [row.event_id, row]))
            const ordered = ids.flatMap((id) => {
              const row = byId.get(id)
              const cause = row ? decodeCause(row.cause) : null
              return row &&
                cause?.consumer === consumer &&
                cause.lane === lane &&
                cause.index === index &&
                cause.attempt === attempt
                ? [row]
                : []
            })
            if (ordered.length !== ids.length) {
              throw new A2Error(
                'PARTIAL_DUPLICATE_BATCH',
                'returned event retry does not match the committed batch',
              )
            }
            return {
              outcome: 'completed',
              events:
                events.length === 0
                  ? []
                  : idempotentReplay(events, ordered.map(toStored)),
            }
          }
          if (
            Number(cursor.attempt_count) !== attempt ||
            cursor.claim_holder === null ||
            cursor.failed_at !== null
          ) {
            return { outcome: 'superseded' }
          }

          if (liveOwnersOf(sessionId, clearIndex, ids).length > 0) {
            throw new A2Error(
              'PARTIAL_DUPLICATE_BATCH',
              'returned event batch contains an already-appended event id',
            )
          }

          const inserted = insertBatch({
            sessionId,
            events,
            clearIndex,
            consumers,
            cause: { consumer, lane, index, attempt },
          })
          const returned = JSON.stringify(ids)
          if (cursor.kind === 'lane') {
            finishLaneEvent.run(
              attempt,
              returned,
              sessionId,
              consumer,
              lane,
              index,
            )
          } else {
            recordCompletion.run(
              index,
              attempt,
              returned,
              sessionId,
              consumer,
              cursor.cursor_key,
            )
          }
          advance(sessionId, cursor)
          return { outcome: 'completed', events: inserted }
        }),
      )
    },

    async failAttempt({
      sessionId,
      consumer,
      lane,
      index,
      attempt,
      error,
      maxFailures,
      retryAfterMs,
    }) {
      return wrap(() =>
        tx(() => {
          if (index <= clearIndexOf(sessionId)) {
            return { outcome: 'superseded', failureCount: 0 }
          }
          const current = cursorOf(sessionId, { consumer, lane, index })
          if (!current) {
            if (!selectEvent.get(sessionId, index)) {
              throw new TypeError(
                `no event at index ${index} in session '${sessionId}'`,
              )
            }
            return { outcome: 'superseded', failureCount: 0 }
          }
          if (toNumber(current.head) !== index) {
            return { outcome: 'superseded', failureCount: 0 }
          }
          const failureCount = Number(current.failure_count)
          if (Number(current.attempt_count) !== attempt) {
            return { outcome: 'superseded', failureCount }
          }
          if (
            current.claim_holder === null &&
            current.last_failed_attempt !== null &&
            Number(current.last_failed_attempt) === attempt
          ) {
            return {
              outcome: current.failed_at === null ? 'failed' : 'dead_lettered',
              failureCount,
            }
          }
          if (current.failed_at !== null) {
            return { outcome: 'dead_lettered', failureCount }
          }
          if (current.claim_holder === null) {
            return { outcome: 'superseded', failureCount }
          }

          const now = clock.now().getTime()
          const nextFailureCount = failureCount + 1
          const deadLettered = nextFailureCount >= maxFailures
          db.prepare(
            `update a2_cursors set
               failure_count = ?,
               last_error = ?,
               last_failed_at = ?,
               last_failed_attempt = ?,
               failed_at = ?,
               claim_holder = null,
               claim_expires_at = ?
             where session_id = ? and consumer = ? and cursor_key = ?`,
          ).run(
            nextFailureCount,
            error,
            now,
            attempt,
            deadLettered ? now : null,
            deadLettered || retryAfterMs === undefined
              ? null
              : now + retryAfterMs,
            sessionId,
            consumer,
            current.cursor_key,
          )
          if (deadLettered) {
            releasePins(sessionId, consumer, current.cursor_key, index)
          }
          return {
            outcome: deadLettered ? 'dead_lettered' : 'failed',
            failureCount: nextFailureCount,
          }
        }),
      )
    },

    async deadLetters(sessionId) {
      return wrap(() => {
        const rows = db
          .prepare<HeadRow>(
            `${HEAD_SELECT}
              where cursor.session_id = ?
                and cursor.failed_at is not null
                and cursor.head > coalesce(
                  (select clear_index from a2_clears where session_id = ?), 0
                )
              order by cursor.head, cursor.consumer`,
          )
          .all(sessionId, sessionId)
        return rows.map(toHead)
      })
    },

    async redrive({ sessionId, consumer, index, action, consumers }) {
      return wrap(() =>
        tx(() => {
          const clearIndex = clearIndexOf(sessionId)
          const cursor =
            index > clearIndex
              ? db
                  .prepare<CursorRow>(
                    `select * from a2_cursors
                      where session_id = ? and consumer = ? and head = ?
                        and failed_at is not null`,
                  )
                  .get(sessionId, consumer, index)
              : undefined
          if (cursor) {
            refreshLogTypes(sessionId, consumers)
            if (action === 'skip') {
              if (cursor.kind === 'lane') {
                finishLaneEvent.run(
                  null,
                  null,
                  sessionId,
                  consumer,
                  cursor.lane,
                  index,
                )
              }
              advance(sessionId, cursor)
            } else {
              db.prepare(
                `update a2_cursors set failed_at = null, failure_count = 0
                  where session_id = ? and consumer = ? and cursor_key = ?`,
              ).run(sessionId, consumer, cursor.cursor_key)
            }
          }
          return {
            redriven: cursor !== undefined,
            hasPending: hasPending(sessionId, clearIndex, consumers),
          }
        }),
      )
    },

    async readState(sessionId, reducerName, stateOptions) {
      return wrap(() => {
        const throughIndex = stateOptions?.throughIndex ?? null
        const snapshotThroughIndex =
          stateOptions?.snapshotThroughIndex ?? throughIndex
        const rows = db
          .prepare<StateReadRow>(
            `with boundary as materialized (
             select coalesce(
               (select clear_index from a2_clears where session_id = ?), 0
             ) as clear_index
           ), head as materialized (
             select up_to_index, state, updated_at
               from a2_snapshots
              where session_id = ? and reducer_name = ?
                and up_to_index >= (select clear_index from boundary)
           ), snapshot as materialized (
             select up_to_index, state from (
               select up_to_index, state from head
                where (? is null or up_to_index <= ?)
               union all
               select up_to_index, state
                 from a2_snapshot_history
                where session_id = ? and reducer_name = ?
                  and up_to_index >= (select clear_index from boundary)
                  and (? is null or up_to_index <= ?)
             ) order by up_to_index desc limit 1
             )
             select 0 as row_order, 'snapshot' as row_kind,
                    (select clear_index from boundary) as clear_index,
                    (select up_to_index from head) as head_index,
                    (select up_to_index from snapshot) as snapshot_index,
                    (select state from snapshot) as snapshot_state,
                    null as session_id, null as idx, null as event_type,
                    null as payload, null as event_id, null as created_at,
                    null as cause
             union all
             select 1 as row_order, 'event' as row_kind,
                    null as clear_index,
                    (select up_to_index from head) as head_index,
                    null as snapshot_index, null as snapshot_state,
                    event.session_id, event.idx, event.event_type,
                    event.payload, event.event_id, event.created_at,
                    event.cause
             from a2_events as event
             where event.session_id = ?
               and event.idx > max(
                 coalesce((select up_to_index from snapshot), 0),
                 (select clear_index from boundary) - 1
               )
               and (? is null or event.idx <= ?)
             order by row_order, idx`,
          )
          .all(
            sessionId,
            sessionId,
            reducerName,
            snapshotThroughIndex,
            snapshotThroughIndex,
            sessionId,
            reducerName,
            snapshotThroughIndex,
            snapshotThroughIndex,
            sessionId,
            throughIndex,
            throughIndex,
          )
        const snapshot = rows.find((row) => row.row_kind === 'snapshot')
        const clearIndex = Number(snapshot?.clear_index ?? 0)
        return {
          ...(clearIndex > 0 ? { clearIndex } : {}),
          headIndex:
            snapshot?.head_index === null || snapshot?.head_index === undefined
              ? null
              : Number(snapshot.head_index),
          snapshot:
            snapshot?.snapshot_index !== null &&
            snapshot?.snapshot_index !== undefined
              ? {
                  index: Number(snapshot.snapshot_index),
                  state: JSON.parse(snapshot.snapshot_state!),
                }
              : null,
          events: rows
            .filter(
              (row): row is StateReadRow & EventRow => row.row_kind === 'event',
            )
            .map(toEvent),
        }
      })
    },

    async putSnapshots(sessionId, reducerName, writes) {
      await wrap(() =>
        tx(() => {
          const selectSnapshotHead = db.prepare<SnapshotHeadRow>(
            `select up_to_index, state, updated_at from a2_snapshots
              where session_id = ? and reducer_name = ?`,
          )
          const unfinished = db.prepare<Record<string, unknown>>(
            `select 1 from a2_cursors
              where session_id = ? and consumer = ? and cursor_key = ?
                and head = ? and head > ? and failed_at is null`,
          )
          const insertPin = db.prepare(
            `insert or ignore into a2_snapshot_pins
               (session_id, consumer, cursor_key, event_index, reducer_name, up_to_index)
             values (?, ?, ?, ?, ?, ?)`,
          )
          const hasPin = db.prepare<Record<string, unknown>>(
            `select 1 from a2_snapshot_pins
              where session_id = ? and reducer_name = ? and up_to_index = ?
              limit 1`,
          )
          const putHistory = db.prepare(
            `insert into a2_snapshot_history
               (session_id, reducer_name, up_to_index, state, updated_at)
             values (?, ?, ?, ?, ?)
             on conflict (session_id, reducer_name, up_to_index) do update set
               state = excluded.state, updated_at = excluded.updated_at`,
          )
          const putHead = db.prepare(
            `insert into a2_snapshots
               (session_id, reducer_name, up_to_index, state, updated_at)
             values (?, ?, ?, ?, ?)
             on conflict (session_id, reducer_name) do update set
               up_to_index = excluded.up_to_index,
               state = excluded.state,
               updated_at = excluded.updated_at
             where excluded.up_to_index >= a2_snapshots.up_to_index`,
          )
          const deleteHistory = db.prepare(
            `delete from a2_snapshot_history
              where session_id = ? and reducer_name = ? and up_to_index = ?`,
          )
          const clearIndex = clearIndexOf(sessionId)
          for (const write of writes.toSorted((a, b) => a.index - b.index)) {
            // A fold from before the latest clear describes a lifetime that is gone.
            if (write.index < clearIndex) continue
            for (const pin of write.pins ?? []) {
              const cursorKey = cursorKeyOf(pin.lane, pin.index)
              if (
                unfinished.get(
                  sessionId,
                  pin.consumer,
                  cursorKey,
                  pin.index,
                  clearIndex,
                )
              ) {
                insertPin.run(
                  sessionId,
                  pin.consumer,
                  cursorKey,
                  pin.index,
                  reducerName,
                  write.index,
                )
              }
            }
            const head = selectSnapshotHead.get(sessionId, reducerName)
            const now = clock.now().getTime()
            if (!head || write.index >= Number(head.up_to_index)) {
              if (
                head &&
                write.index > Number(head.up_to_index) &&
                Number(head.up_to_index) >= clearIndex &&
                hasPin.get(sessionId, reducerName, Number(head.up_to_index))
              ) {
                putHistory.run(
                  sessionId,
                  reducerName,
                  Number(head.up_to_index),
                  head.state,
                  Number(head.updated_at),
                )
              }
              putHead.run(
                sessionId,
                reducerName,
                write.index,
                JSON.stringify(write.state) ?? 'null',
                now,
              )
              deleteHistory.run(sessionId, reducerName, write.index)
            } else if (
              write.index < Number(head.up_to_index) &&
              hasPin.get(sessionId, reducerName, write.index)
            ) {
              putHistory.run(
                sessionId,
                reducerName,
                write.index,
                JSON.stringify(write.state) ?? 'null',
                now,
              )
            }
          }
        }),
      )
    },

    presence: {
      async set(ns, participant, values, meta) {
        const entries = Object.entries(values)
        if (entries.length === 0) return
        wrap(() =>
          tx(() => {
            const atMs = meta.at.getTime()
            // Expiry anchors on the storage clock — the sender's `at`
            // orders writes but never anchors their lifetime.
            const nowMs = clock.now().getTime()
            const expiresAtMs = nowMs + meta.ttlMs
            for (const [field, value] of entries) {
              // Field-wise LWW against values and tombstones alike: an
              // unexpired stored row with a strictly newer `at` survives;
              // ties go to the incoming write (memory parity).
              upsertPresence.run(
                ns,
                participant,
                field,
                JSON.stringify(value) ?? 'null',
                meta.seen,
                atMs,
                expiresAtMs,
                nowMs,
              )
            }
          }),
        )
      },

      async read(ns) {
        return wrap(() => {
          const now = clock.now().getTime()
          // The sweep is opportunistic cleanup; the select's filter
          // alone keeps expired rows out of this result.
          sweepPresence.run(ns, now)
          const rows = selectPresence.all(ns, now)
          return rows.map((row) => ({
            participant: row.participant,
            field: row.field,
            value: JSON.parse(row.value) as unknown,
            seen: Number(row.seen),
            at: new Date(Number(row.at)),
            expiresAt: new Date(Number(row.expires_at)),
          }))
        })
      },
    },

    stream(sessionId, opts) {
      const readAfter = (afterIndex: number): StoredEvent[] =>
        wrap(() => {
          // A cursor below the latest marker resumes at it.
          const rows = db
            .prepare<EventRow>(
              `select * from a2_events
                where session_id = ? and idx > ?
                  and idx >= coalesce((select clear_index from a2_clears where session_id = ?), 0)
                order by idx`,
            )
            .all(sessionId, afterIndex, sessionId)
          return rows.map(toStored)
        })
      return {
        [Symbol.asyncIterator](): AsyncIterator<Event> {
          let last = opts?.startAfter ?? 0
          let buffer: StoredEvent[] = []
          let closed = false
          let wake: (() => void) | null = null
          const appended = (): void => wake?.()
          const waiting = waiters.get(sessionId) ?? new Set()
          waiters.set(sessionId, waiting)
          waiting.add(appended)
          const close = (): IteratorResult<Event> => {
            closed = true
            buffer = []
            waiting.delete(appended)
            if (waiting.size === 0 && waiters.get(sessionId) === waiting) {
              waiters.delete(sessionId)
            }
            wake?.()
            return { value: undefined, done: true }
          }
          return {
            async next(): Promise<IteratorResult<Event>> {
              for (;;) {
                if (closed) return { value: undefined, done: true }
                if (buffer.length === 0) buffer = readAfter(last)
                const row = buffer.shift()
                if (row) {
                  last = row.index
                  return { value: row, done: false }
                }
                await new Promise<void>((resolve) => {
                  wake = resolve
                })
                wake = null
              }
            },
            async return(): Promise<IteratorResult<Event>> {
              return close()
            },
          }
        },
      }
    },

    async clear({ sessionId, ifLastIndex, cause }) {
      return wrap(() =>
        tx(() => {
          const clearIndex = clearIndexOf(sessionId)
          if (cause) assertCurrentCause({ sessionId, cause, clearIndex })
          const head = headOf(sessionId)
          if (ifLastIndex !== undefined && clearIndex === ifLastIndex + 1) {
            return { cleared: true, index: head, clearIndex }
          }
          if (ifLastIndex !== undefined && ifLastIndex !== head) {
            return { cleared: false, index: head, clearIndex }
          }
          if (head === 0 || clearIndex === head) {
            return { cleared: true, index: head, clearIndex }
          }
          const marker = head + 1
          insertEvent.run(
            sessionId,
            marker,
            CLEAR_EVENT_TYPE,
            'null',
            generateId(),
            clock.now().getTime(),
            null,
          )
          notify(sessionId)
          db.prepare(
            `insert into a2_clears (session_id, clear_index) values (?, ?)
             on conflict (session_id) do update set clear_index = excluded.clear_index`,
          ).run(sessionId, marker)
          // One row per log consumer: they count from the marker. Lane and
          // concurrent cursors at or below it are superseded by the marker
          // alone, and reclaim deletes them.
          db.prepare(
            `update a2_cursors
                set position = ?, head = null, ${FRESH_DISPATCH},
                    completed_idx = null, completed_attempt = null,
                    returned_event_ids = null
              where session_id = ? and kind = 'log'`,
          ).run(marker, sessionId)
          db.prepare(
            'delete from a2_snapshot_pins where session_id = ? and event_index < ?',
          ).run(sessionId, marker)
          return { cleared: true, index: marker, clearIndex: marker }
        }),
      )
    },

    async reclaim(sessionId) {
      return wrap(() =>
        tx(() => {
          const clearIndex = clearIndexOf(sessionId)
          if (clearIndex === 0) return { deleted: 0, done: true }
          const last = db
            .prepare<{ last: number | bigint | null }>(
              `select max(idx) as last from (
                 select idx from a2_events
                  where session_id = ? and idx < ?
                  order by idx limit ?
               )`,
            )
            .get(sessionId, clearIndex, RECLAIM_BATCH)
          let deleted = 0
          if (last && last.last !== null) {
            const through = Number(last.last)
            deleted = Number(
              db
                .prepare(
                  'delete from a2_events where session_id = ? and idx <= ?',
                )
                .run(sessionId, through).changes,
            )
            db.prepare(
              'delete from a2_lane_events where session_id = ? and idx <= ?',
            ).run(sessionId, through)
            db.prepare(
              `delete from a2_cursors
                where session_id = ? and kind = 'event' and position < ?`,
            ).run(sessionId, through)
          }
          const done =
            db
              .prepare<Record<string, unknown>>(
                'select 1 from a2_events where session_id = ? and idx < ? limit 1',
              )
              .get(sessionId, clearIndex) === undefined
          // Writes serialize with the clear, so none lands below the marker later.
          if (done) {
            db.prepare(
              `delete from a2_cursors
                where session_id = ? and kind != 'log'
                  and (head is null or head <= ?) and position <= ?`,
            ).run(sessionId, clearIndex, clearIndex)
            for (const table of [
              'a2_snapshot_pins',
              'a2_snapshot_history',
              'a2_snapshots',
            ]) {
              db.prepare(
                `delete from ${table} where session_id = ? and up_to_index < ?`,
              ).run(sessionId, clearIndex)
            }
          }
          return { deleted, done }
        }),
      )
    },
  }
}
