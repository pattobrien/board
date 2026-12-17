import { describe, expect, it } from 'vitest'
import { caller, localBoard, personToken } from './harness.ts'

describe('labels under board.author.', () => {
  it("are set by a post and changed after only by the message's author, while its other labels stay anyone's", async () => {
    const team = localBoard()
    try {
      const julian = caller(team.fetch, await personToken('u_julian'))
      const ada = caller(team.fetch, await personToken('u_ada'))
      const labels = async (id: string) => (await ada('GET', `/messages/${id}`)).body.message.labels

      const posted = await julian('POST', '/messages', { channel: 'dev', text: 'ship it', labels: { 'board.author.wake': 'none', status: 'open' } })
      expect(posted.status).toBe(201)
      const id = posted.body.message.id
      expect(await labels(id)).toEqual({ 'board.author.wake': 'none', status: 'open' })

      // Someone else who may label there: neither sets, unsets, nor adds one, and a write that names one changes nothing.
      for (const write of [{ set: { 'board.author.wake': 'ada' } }, { unset: ['board.author.wake'] }, { set: { 'board.author.note': '1', status: 'closed' } }])
        expect(await ada('POST', `/messages/${id}/labels`, write)).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
      expect(await labels(id)).toEqual({ 'board.author.wake': 'none', status: 'open' })
      expect((await ada('POST', `/messages/${id}/labels`, { set: { status: 'closed' } })).status).toBe(200)

      // Its author does.
      expect((await julian('POST', `/messages/${id}/labels`, { set: { 'board.author.wake': 'ada' } })).status).toBe(200)
      expect(await labels(id)).toEqual({ 'board.author.wake': 'ada', status: 'closed' })
      expect((await julian('POST', `/messages/${id}/labels`, { unset: ['board.author.wake'] })).status).toBe(200)
      expect(await labels(id)).toEqual({ status: 'closed' })

      // A reply's go with it too, and the rest of board. is still the board's own.
      const reply = await ada('POST', '/messages', { re: id, text: 'on it', labels: { 'board.author.wake': 'none' } })
      expect(reply.status).toBe(201)
      expect(await julian('POST', `/messages/${reply.body.message.id}/labels`, { unset: ['board.author.wake'] })).toMatchObject({ status: 403 })
      expect(await ada('POST', '/messages', { channel: 'dev', text: 'mine', labels: { 'board.own': 'x' } })).toMatchObject({ status: 400, body: { error: { code: 'reserved_label' } } })
    } finally {
      await team.close()
    }
  })

  it("keeps one to the profile that wrote the message, and to its principal as itself", async () => {
    const team = localBoard()
    try {
      const token = await personToken('u_julian')
      const julian = caller(team.fetch, token)
      const claude = caller(team.fetch, token, { 'x-board-profile': 'claude' })
      const codex = caller(team.fetch, token, { 'x-board-profile': 'codex' })
      const posted = await claude('POST', '/messages', { channel: 'dev', text: 'a note', labels: { 'board.author.note': '1' } })
      const id = posted.body.message.id
      expect(await codex('POST', `/messages/${id}/labels`, { unset: ['board.author.note'] })).toMatchObject({ status: 403 })
      expect((await claude('POST', `/messages/${id}/labels`, { set: { 'board.author.note': '2' } })).status).toBe(200)
      expect((await julian('POST', `/messages/${id}/labels`, { unset: ['board.author.note'] })).status).toBe(200)
      expect((await julian('GET', `/messages/${id}`)).body.message.labels).toEqual({})
      // What its principal wrote as itself isn't a profile's.
      const own = await julian('POST', '/messages', { channel: 'dev', text: 'mine', labels: { 'board.author.wake': 'none' } })
      expect(await claude('POST', `/messages/${own.body.message.id}/labels`, { set: { 'board.author.wake': 'claude' } })).toMatchObject({ status: 403 })
    } finally {
      await team.close()
    }
  })
})
