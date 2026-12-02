import { describe, expect, it, vi } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { postgres } from '../src/backend-postgres/index.ts'
import { durableAlarms } from '../src/backend-postgres/scheduler-cloudflare.ts'
import { memoryBlob } from '../src/server/blob.ts'
import { durableStorage } from './durable-storage.ts'
import { board, BOARD_URL } from './harness.ts'
import { freshPoolWithTables } from './postgres-harness.ts'
import { testAuth, testLocal } from './tokens.ts'

function durableObject(pool: Awaited<ReturnType<typeof freshPoolWithTables>>, object = durableStorage()) {
  const scheduler = durableAlarms(object.storage)
  const backend = postgres({ blob: memoryBlob(), pool, scheduler })
  const team = board({ backend, authenticate: oidcTokens({ ...testAuth, local: testLocal }), url: BOARD_URL })
  return { object, scheduler, backend, team, ring: () => object.ring(scheduler) }
}

describe('postgres() on a Durable Object alarm', () => {
  it("sends what's scheduled when the object's alarm rings, and not before", async () => {
    const { object, team, backend, ring } = durableObject(await freshPoolWithTables())
    try {
      const root = (await team.post('dev', 'deploy')).id
      await team.schedule({ re: root }, { text: 'did it land?', in: '1s' })
      await vi.waitFor(() => expect(object.state.alarm).not.toBeNull(), { timeout: 5_000 })
      expect((await team.thread(root)).replies).toEqual([])
      await vi.waitFor(async () => {
        await ring()
        expect((await team.thread(root)).replies.map((m) => m.text)).toEqual(['did it land?'])
      }, { timeout: 10_000 })
    } finally {
      await backend.close()
      object.close()
    }
  }, 20_000)

  it('opens the board when the alarm wakes an object no request has reached yet', async () => {
    const pool = await freshPoolWithTables()
    const first = durableObject(pool)
    const root = (await first.team.post('dev', 'deploy')).id
    await first.team.schedule({ re: root }, { text: 'did it land?', in: '1s' })
    await vi.waitFor(() => expect(first.object.state.alarm).not.toBeNull(), { timeout: 5_000 })
    await first.backend.close()

    const woken = durableObject(pool, first.object)
    try {
      await vi.waitFor(async () => {
        await woken.ring()
        expect(first.object.rows("select key from board_scheduler_tasks where key like 'append%'")).toEqual([])
        expect((await woken.team.thread(root)).replies.map((m) => m.text)).toEqual(['did it land?'])
      }, { timeout: 10_000 })
    } finally {
      await woken.backend.close()
      first.object.close()
    }
  }, 20_000)

  it('fails the alarm, for the platform to ring again, when the board cannot open', async () => {
    const object = durableStorage()
    const scheduler = durableAlarms(object.storage)
    try {
      await expect(scheduler.alarm()).rejects.toThrow("the board didn't take its alarm: 500")
    } finally {
      object.close()
    }
  })
})
