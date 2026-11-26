import { DatabaseSync } from 'node:sqlite'
import type { DrainableServer, SchedulerTask } from 'experimental-a2/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { alarmScheduler, type AlarmStorage } from '../src/scheduler/alarm.ts'

/** A Durable Object's storage, as far as the scheduler uses it: SQLite, and one alarm, which `fire` rings as the platform does. */
function durableObject() {
  const db = new DatabaseSync(':memory:')
  const state: { alarm: number | null } = { alarm: null }
  const storage: AlarmStorage = {
    sql: {
      exec(query, ...bindings) {
        if (bindings.length === 0 && query.trim().split(';').filter((statement) => statement.trim()).length > 1) {
          db.exec(query)
          return { toArray: () => [] }
        }
        const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, string | number | null>[]
        return { toArray: () => rows }
      },
    },
    transactionSync: (closure) => closure(),
    getAlarm: async () => state.alarm,
    async setAlarm(at) {
      state.alarm = at
    },
  }
  return {
    storage,
    state,
    pending: () => db.prepare('select key, attempts from board_scheduler_tasks order by due_at, key').all() as { key: string; attempts: number }[],
    /** Rings the alarm if it's due: the platform clears it, then calls the object's `alarm()`. */
    async fire(scheduler: { alarm(): Promise<void> }) {
      if (state.alarm === null || state.alarm > Date.now()) return false
      state.alarm = null
      await scheduler.alarm()
      return true
    },
  }
}

const drain = (sessionId: string, dueAt: number): SchedulerTask => ({ version: 1, kind: 'drain', contract: 'board', sessionId, dueAt })

/** A server that records what it's asked to drain, and fails or holds a session a test names. */
function server() {
  const drained: string[] = []
  const failing = new Set<string>()
  const held = new Map<string, Promise<void>>()
  const target: DrainableServer = {
    contract: { name: 'board' },
    async drain(sessionId) {
      drained.push(sessionId)
      await held.get(sessionId)
      if (failing.has(sessionId)) throw new Error(`can't drain ${sessionId}`)
      return { settled: true }
    },
  }
  return { target, drained, failing, held }
}

describe('a scheduler on a Durable Object alarm', () => {
  const START = Date.parse('2026-10-01T00:00:00Z')
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: START })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('sets the alarm to the earliest task, runs what is due when it rings, and sets it to the next', async () => {
    const object = durableObject()
    const { target, drained } = server()
    const scheduler = alarmScheduler(object.storage)
    scheduler.handler(target)
    await scheduler.schedule(drain('late', START + 10_000))
    expect(object.state.alarm).toBe(START + 10_000)
    await scheduler.schedule(drain('early', START + 5_000))
    expect(object.state.alarm).toBe(START + 5_000)
    expect(await object.fire(scheduler)).toBe(false)

    vi.setSystemTime(START + 5_000)
    expect(await object.fire(scheduler)).toBe(true)
    expect(drained).toEqual(['early'])
    expect(object.state.alarm).toBe(START + 10_000)

    vi.setSystemTime(START + 10_000)
    await object.fire(scheduler)
    expect(drained).toEqual(['early', 'late'])
    expect(object.pending()).toEqual([])
    expect(object.state.alarm).toBeNull()
  })

  it('runs a task asked for twice once', async () => {
    const object = durableObject()
    const { target, drained } = server()
    const scheduler = alarmScheduler(object.storage)
    scheduler.handler(target)
    await scheduler.schedule(drain('board', START + 1_000))
    await scheduler.schedule(drain('board', START + 1_000))
    await scheduler.schedule(drain('board', START + 2_000))
    expect(object.pending()).toHaveLength(2)
    vi.setSystemTime(START + 2_000)
    await object.fire(scheduler)
    expect(drained).toEqual(['board', 'board'])
  })

  it('runs what an object left pending, in the object that replaces it', async () => {
    const object = durableObject()
    const before = alarmScheduler(object.storage)
    before.handler(server().target)
    await before.schedule(drain('board', START + 60_000))

    const { target, drained } = server()
    const after = alarmScheduler(object.storage)
    after.handler(target)
    vi.setSystemTime(START + 60_000)
    await object.fire(after)
    expect(drained).toEqual(['board'])
    expect(object.pending()).toEqual([])
  })

  it('tries a failed task again, later each time, and drops one that never works', async () => {
    const object = durableObject()
    const { target, drained, failing } = server()
    const scheduler = alarmScheduler(object.storage)
    scheduler.handler(target)
    failing.add('board')
    await scheduler.schedule(drain('board', START))
    await object.fire(scheduler)
    expect(drained).toEqual(['board'])
    expect(object.pending()).toMatchObject([{ attempts: 1 }])
    expect(object.state.alarm).toBe(START + 1_000)

    vi.setSystemTime(START + 1_000)
    await object.fire(scheduler)
    expect(object.pending()).toMatchObject([{ attempts: 2 }])
    expect(object.state.alarm).toBe(START + 3_000)

    failing.delete('board')
    vi.setSystemTime(START + 3_000)
    await object.fire(scheduler)
    expect(drained).toEqual(['board', 'board', 'board'])
    expect(object.pending()).toEqual([])

    failing.add('never')
    await scheduler.schedule(drain('never', Date.now()))
    for (let tries = 0; object.state.alarm !== null && tries < 100; tries++) {
      vi.setSystemTime(object.state.alarm)
      await object.fire(scheduler)
    }
    expect(drained.filter((sessionId) => sessionId === 'never')).toHaveLength(20)
    expect(object.pending()).toEqual([])
  })

  it('runs a task that comes due while another is still running, without waiting for it', async () => {
    const object = durableObject()
    const { target, drained, held } = server()
    const scheduler = alarmScheduler(object.storage)
    scheduler.handler(target)
    let release = () => {}
    held.set('slow', new Promise<void>((resolve) => (release = resolve)))
    await scheduler.schedule(drain('slow', START))
    await scheduler.schedule(drain('soon', START + 2_000))
    object.state.alarm = null
    const ringing = scheduler.alarm()
    await vi.advanceTimersByTimeAsync(1_000)
    await scheduler.schedule(drain('now', Date.now()))
    await vi.advanceTimersByTimeAsync(0)
    expect(drained).toEqual(['slow', 'now'])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(drained).toEqual(['slow', 'now', 'soon'])
    expect(object.state.alarm).toBeNull()

    await scheduler.schedule(drain('later', START + 30_000))
    release()
    await ringing
    expect(object.pending()).toHaveLength(1)
    expect(object.state.alarm).toBe(START + 30_000)
  })

  it('sets the alarm again for an object that has tasks and no alarm', async () => {
    const object = durableObject()
    const before = alarmScheduler(object.storage)
    await before.schedule(drain('board', START + 5_000))
    object.state.alarm = null

    const after = alarmScheduler(object.storage)
    await after.resume()
    expect(object.state.alarm).toBe(START + 5_000)
  })
})
