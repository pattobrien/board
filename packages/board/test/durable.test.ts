import { describe, expect, it } from 'vitest'
import { durable } from '../src/store/durable.ts'
import { memoryBlob } from '../src/server/blob.ts'
import { durableStorage } from './durable-storage.ts'
import { mount, BOARD_URL, testAuth, testLocal } from './harness.ts'

/** A board whose store is a Durable Object's SQLite, with its limits, as `cloudflare()` keeps one: its own code's handle. */
const board = () => mount({ store: durable(durableStorage().storage), blob: memoryBlob(), auth: { ...testAuth, local: testLocal }, url: BOARD_URL })

describe("a board in a Durable Object's SQLite, past what SQLite takes there", () => {
  it('keeps a message with more labels and mentions than a statement binds values', async () => {
    const team = board()
    const labels = Object.fromEntries(Array.from({ length: 70 }, (_, n) => [`key-${n}`, `value-${n}`]))
    const text = Array.from({ length: 70 }, (_, n) => `@[slack:user:U${n}]`).join(' ')
    const posted = await team.post('limits', { text, labels })
    await team.post('limits', 'another, with neither')

    const { messages } = await team.channel('limits').messages()
    expect(messages.map((message) => message.id)).toContain(posted.id)
    expect(messages.find((message) => message.id === posted.id)).toMatchObject({ text, labels })
    expect((await team.threads({ label: { 'key-69': 'value-69' } })).threads.map((thread) => thread.message.id)).toEqual([posted.id])
    expect((await team.threads({ mentions: 'slack:user:U69' })).threads.map((thread) => thread.message.id)).toEqual([posted.id])
  })

  it('finds text longer than a LIKE pattern may be', async () => {
    const team = board()
    const long = 'the quick brown fox jumps over the lazy dog, and then 100% of the way_back again'
    const posted = await team.post('limits', `Before. ${long.toUpperCase()}. After.`)
    await team.post('limits', 'the quick brown fox stays home')
    expect(long.length).toBeGreaterThan(50)
    expect((await team.threads({ text: long })).threads.map((thread) => thread.message.id)).toEqual([posted.id])
    expect((await team.threads({ text: long.replace('100%', '100_') })).threads).toEqual([])
    expect((await team.threads({ text: 'quick brown' })).threads).toHaveLength(2)
  })

  it('reads a thread, and a page of threads, of more messages than a statement binds values', async () => {
    const team = board()
    const root = await team.post('limits', 'a long thread')
    for (let n = 0; n < 130; n++) await team.reply(root.id, `reply ${n}`)
    const thread = await team.thread(root.id, { limit: 500 })
    expect(thread.replies.map((reply) => reply.text)).toEqual(Array.from({ length: 130 }, (_, n) => `reply ${n}`))
    for (let n = 0; n < 130; n++) await team.post(`limits/${n}`, `thread ${n}`)
    expect((await team.threads({ channel: 'limits/', limit: 500 })).threads).toHaveLength(131)
  })
})
