import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { A2Store, AppendEvent } from 'experimental-a2/server'
import { sqlite } from 'experimental-a2/store-sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import type { HeadRef, StoreConsumer } from '../src/store/a2-internals.ts'
import { a2Sqlite, type SqliteDriver } from '../src/store/a2-sqlite.ts'
import { durableSqlite } from '../src/store/durable.ts'
import { durableStorage } from './durable-storage.ts'
import { nodeSqlite } from './sqlite-driver.ts'

const dir = mkdtempSync(join(tmpdir(), 'board-a2-sqlite-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function random(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, int: (below: number) => Math.floor(next() * below), pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!, chance: (p: number) => next() < p }
}

const TABLES = ['a2_events', 'a2_cursors', 'a2_lane_events', 'a2_snapshots', 'a2_snapshot_history', 'a2_snapshot_pins', 'a2_clears', 'a2_presence']

const dump = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Object.fromEntries(TABLES.map((table) => [table, db.prepare(`select * from ${table} order by rowid`).all().map((row) => ({ ...row }))]))
  } finally {
    db.close()
  }
}

const SESSIONS = ['one', 'two']
const CONSUMERS: StoreConsumer[] = [
  { name: 'log', log: { lane: 'main', types: ['a', 'b'], backfill: true } },
  { name: 'tail', log: { lane: 'main', types: null, backfill: false } },
  { name: 'lanes' },
  { name: 'each' },
]
const MAX_FAILURES = 3

type Claimed = HeadRef & { sessionId: string; attempt: number }

/** One of the newest claims, which are the ones most likely still held. */
const recent = (claimed: readonly Claimed[], which: number): Claimed | undefined => claimed[claimed.length - 1 - (which % Math.min(claimed.length, 3))]

/** One store, with the clock and the IDs a run gives it, and what it has claimed so far. */
function harness(store: A2Store, clock: { at: number }) {
  const claimed: Claimed[] = []
  const answer = async (call: () => Promise<unknown>) => {
    try {
      return { ok: await call() }
    } catch (error) {
      const { name, code, message, details } = error as { name?: string; code?: string; message?: string; details?: unknown }
      return { error: { name, code, message, details } }
    }
  }
  return { store, clock, claimed, answer }
}

/** A step of a run: the same call, with the same arguments, for either store. */
type Step = (on: ReturnType<typeof harness>) => Promise<unknown>

function steps(seed: number, length: number): Step[] {
  const r = random(seed)
  const made: string[] = []
  let events = 0
  const event = (): AppendEvent => {
    const type = r.pick(['a', 'b', 'c'])
    const n = ++events
    return {
      type,
      payload: { n, nested: { z: 1, a: [n] } },
      ...(r.chance(0.6) ? { id: `e${n}` } : {}),
      ...(r.chance(0.5)
        ? { targets: [...(r.chance(0.7) ? [{ consumer: 'lanes', lane: `lane-${r.int(2)}` }] : []), ...(r.chance(0.5) ? [{ consumer: 'each', lane: null }] : [])] }
        : {}),
    }
  }
  const out: Step[] = []
  for (let i = 0; i < length; i++) {
    const sessionId = r.pick(SESSIONS)
    const consumers = r.chance(0.85) ? CONSUMERS : r.chance(0.5) ? CONSUMERS.slice(0, 2) : undefined
    const roll = r.next()
    const at = r.int(1_000)
    const which = r.int(1_000)
    if (roll < 0.22) {
      const batch = Array.from({ length: 1 + r.int(3) }, event)
      for (const each of batch) if (each.id) made.push(each.id)
      const retried = r.chance(0.15) && made.length > 0 ? [{ type: 'a', payload: { n: 0 }, id: r.pick(made) }, ...(r.chance(0.5) ? batch : [])] : batch
      const conditional = r.chance(0.2)
      const caused = r.chance(0.2)
      out.push(({ store, claimed, answer }) =>
        answer(async () => {
          const head = (await store.read(sessionId)).at(-1)?.index ?? 0
          const claim = caused ? recent(claimed, which) : undefined
          const cause = claim && { consumer: claim.consumer, lane: claim.lane, index: claim.index, attempt: claim.attempt }
          return store.append(claim?.sessionId ?? sessionId, structuredClone(retried).map((each) => (cause ? { ...each, cause } : each)), {
            ...(consumers ? { consumers } : {}),
            ...(conditional ? { ifLastIndex: head + (which % 4 === 0 ? 1 : 0) } : {}),
          })
        }),
      )
    } else if (roll < 0.42) {
      const through = r.chance(0.2) ? r.int(40) : undefined
      const excluding = r.chance(0.15)
      const failing = r.chance(0.8)
      out.push(({ store, claimed, answer }) =>
        answer(async () => {
          const result = await store.claimAvailable({
            sessionId,
            holder: `holder-${i}`,
            ttlMs: 5_000,
            ...(consumers ? { consumers } : {}),
            ...(failing ? { maxFailures: MAX_FAILURES } : {}),
            ...(through !== undefined ? { through } : {}),
            ...(excluding && claimed.length > 0 ? { exclude: [claimed[which % claimed.length]!] } : {}),
          })
          if (result.outcome === 'claimed')
            for (const head of result.events) if (head.failedAt === null) claimed.push({ sessionId, consumer: head.consumer, lane: head.lane, index: head.index, attempt: head.attemptCount })
          return result
        }),
      )
    } else if (roll < 0.58) {
      const returned = Array.from({ length: r.int(3) }, () => ({ ...event(), id: `r${++events}` }))
      const stale = r.chance(0.15)
      out.push(({ store, claimed, answer }) =>
        answer(async () => {
          const claim = recent(claimed, which)
          if (!claim) return null
          return store.completeAttempt({
            sessionId: claim.sessionId,
            consumer: claim.consumer,
            lane: claim.lane,
            index: claim.index,
            attempt: claim.attempt - (stale ? 1 : 0),
            events: structuredClone(returned),
            ...(consumers ? { consumers } : {}),
          })
        }),
      )
    } else if (roll < 0.68) {
      const retryAfterMs = r.chance(0.5) ? 2_000 : undefined
      out.push(({ store, claimed, answer }) =>
        answer(async () => {
          const claim = recent(claimed, which)
          if (!claim) return null
          return store.failAttempt({ sessionId: claim.sessionId, consumer: claim.consumer, lane: claim.lane, index: claim.index, attempt: claim.attempt, error: `failed at step ${i}`, maxFailures: MAX_FAILURES, ...(retryAfterMs ? { retryAfterMs } : {}) })
        }),
      )
    } else if (roll < 0.74) {
      out.push(({ store, claimed, answer }) =>
        answer(() =>
          store.renewClaims({
            sessionId,
            holder: `holder-${which % (i + 1)}`,
            claims: claimed.filter((claim) => claim.sessionId === sessionId).slice(-4),
            ttlMs: 5_000,
          }),
        ),
      )
    } else if (roll < 0.8) {
      out.push(async ({ clock }) => void (clock.at += at * 10))
    } else if (roll < 0.86) {
      const index = r.int(30)
      out.push(({ store, claimed, answer }) =>
        answer(async () => {
          await store.putSnapshots(sessionId, 'reducer', [
            { index, state: { index }, pins: claimed.filter((claim) => claim.sessionId === sessionId).slice(-2) },
            { index: index + 3, state: { index: index + 3 } },
          ])
          return [await store.readState(sessionId, 'reducer'), await store.readState(sessionId, 'reducer', { throughIndex: index + 1 }), await store.readState(sessionId, 'reducer', { throughIndex: index + 5, snapshotThroughIndex: index })]
        }),
      )
    } else if (roll < 0.9) {
      out.push(({ store, answer }) =>
        answer(async () => {
          const dead = await store.deadLetters!(sessionId)
          const target = dead[which % Math.max(dead.length, 1)]
          return [dead, target ? await store.redrive!({ sessionId, consumer: target.consumer, index: target.index, action: which % 2 === 0 ? 'retry' : 'skip', ...(consumers ? { consumers } : {}) }) : null]
        }),
      )
    } else if (roll < 0.94) {
      const consumer = r.pick([CONSUMERS[0]!, CONSUMERS[1]!])
      out.push(({ store, answer }) => answer(async () => (consumer.log ? store.wakeLog({ sessionId, consumer: { ...consumer, log: consumer.log } }) : null)))
    } else if (roll < 0.97) {
      const conditional = r.chance(0.5)
      out.push(({ store, answer }) =>
        answer(async () => {
          const head = (await store.read(sessionId)).at(-1)?.index ?? 0
          const cleared = await store.clear!({ sessionId, ...(conditional ? { ifLastIndex: head - (which % 3 === 0 ? 1 : 0) } : {}) })
          return [cleared, await store.reclaim!(sessionId)]
        }),
      )
    } else {
      out.push(({ store, clock, answer }) =>
        answer(async () => {
          await store.presence!.set(sessionId, `p${which % 3}`, { cursor: which % 5 === 0 ? null : { x: which } }, { seen: i, at: new Date(clock.at - (which % 2) * 50), ttlMs: 3_000 })
          return store.presence!.read(sessionId)
        }),
      )
    }
    out.push(({ store, answer }) => answer(async () => [await store.cursors(sessionId), await store.read(sessionId, { afterIndex: at % 7 }), await store.read(sessionId, { throughIndex: at % 11 })]))
    if (i % 100 === 50) {
      // More events in a batch than a Durable Object's SQLite binds values, then the same batch again, and half of it.
      const many = Array.from({ length: 130 }, (_, n) => ({ type: 'c', payload: { many: n }, id: `many-${i}-${n}` }))
      out.push(({ store, answer }) => answer(() => store.append(sessionId, structuredClone(many), { consumers: CONSUMERS })))
      out.push(({ store, answer }) => answer(() => store.append(sessionId, structuredClone(many), { consumers: CONSUMERS })))
      out.push(({ store, answer }) => answer(() => store.append(sessionId, [...structuredClone(many).slice(0, 110), { type: 'c', payload: {}, id: `more-${i}` }], { consumers: CONSUMERS })))
    }
  }
  return out
}

/** The ported store's drivers: `node:sqlite` as it is, and a Durable Object's SQLite, with what it refuses. */
const DRIVERS: { name: string; open: (path: string) => SqliteDriver & { close(): void } }[] = [
  { name: 'node:sqlite', open: nodeSqlite },
  {
    name: "a Durable Object's SQLite",
    open(path) {
      const object = durableStorage(path)
      return { ...durableSqlite(object.storage), close: object.close }
    },
  },
]

describe.each(DRIVERS)('the log store a Durable Object keeps, on $name', ({ name, open }) => {
  it.each([1, 2, 3, 4, 5, 6])("answers every call as A2's SQLite store does, and keeps the same rows (run %i)", async (seed) => {
    const paths = { reference: join(dir, `reference-${name.length}-${seed}.db`), ported: join(dir, `ported-${name.length}-${seed}.db`) }
    const start = Date.parse('2026-10-01T00:00:00Z')
    const ids = () => {
      let n = 0
      return () => `generated-${++n}`
    }
    const referenceClock = { at: start }
    const portedClock = { at: start }
    const referenceStore = sqlite({ path: paths.reference, clock: { now: () => new Date(referenceClock.at) }, ids: ids() })
    const driver = open(paths.ported)
    const reference = harness(referenceStore, referenceClock)
    const ported = harness(a2Sqlite(driver, { clock: { now: () => new Date(portedClock.at) }, ids: ids() }), portedClock)
    try {
      const seen = new Map<string, number>()
      const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1)
      for (const [at, step] of steps(seed, 400).entries()) {
        const expected = (await step(reference)) as { ok?: { outcome?: string } | null; error?: { code?: string } } | undefined
        const answered = await step(ported)
        expect(answered, `step ${at}`).toEqual(expected)
        expect(dump(paths.ported), `rows after step ${at}`).toEqual(dump(paths.reference))
        if (expected?.error) count(`error ${expected.error.code}`)
        else if (expected?.ok?.outcome) count(expected.ok.outcome)
      }
      for (const outcome of ['claimed', 'busy', 'settled', 'completed', 'failed', 'dead_lettered', 'superseded', 'error PARTIAL_DUPLICATE_BATCH', 'error LAST_INDEX_MISMATCH', 'error SUPERSEDED_ATTEMPT'])
        expect(seen.get(outcome) ?? 0, outcome).toBeGreaterThan(0)
    } finally {
      referenceStore.close()
      driver.close()
    }
  }, 30_000)

  it('wakes a stream when an event is appended, and ends it when its reader leaves', async () => {
    const driver = open(':memory:')
    const store = a2Sqlite(driver)
    try {
      await store.append('one', [{ type: 'a', payload: 1 }])
      const stream = store.stream('one', { startAfter: 0 })[Symbol.asyncIterator]()
      expect((await stream.next()).value).toMatchObject({ index: 1, payload: 1 })
      const waiting = stream.next()
      await store.append('two', [{ type: 'a', payload: 'elsewhere' }])
      await store.append('one', [{ type: 'a', payload: 2 }, { type: 'a', payload: 3 }])
      expect((await waiting).value).toMatchObject({ index: 2, payload: 2 })
      expect((await stream.next()).value).toMatchObject({ index: 3, payload: 3 })
      const parked = stream.next()
      await stream.return!()
      expect(await parked).toEqual({ value: undefined, done: true })
      expect(await stream.next()).toEqual({ value: undefined, done: true })
    } finally {
      driver.close()
    }
  })
})
