import { describe, expect, it } from 'vitest'
import type { EventsState } from '../src/client/client.ts'
import type { TypingView } from '../src/api/routes.ts'
import { board } from '../src/server/index.ts'
import { http } from '../src/backend-http/index.ts'
import { bearer, BOARD_URL, caller, personToken, testBoard } from './harness.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** How long `request` took, with what it answered. */
async function timed<T>(request: Promise<T>): Promise<{ took: number; answer: T }> {
  const from = Date.now()
  const answer = await request
  return { took: Date.now() - from, answer }
}

/** Two people on one board, and a thread with a reply to type in. */
async function setup() {
  const team = testBoard()
  const julian = caller(team.fetch, await personToken('u_julian'), {})
  const ada = caller(team.fetch, await personToken('u_ada'), {})
  const root = (await julian('POST', '/messages', { channel: 'work', text: 'who takes the flaky test?' })).body.message.id as string
  const reply = (await ada('POST', '/messages', { re: root, text: 'looking' })).body.message.id as string
  const typing = async (as = julian, query = '') => (await as('GET', `/typing${query}`)).body as { typing: TypingView[]; cursor: string }
  return { team, julian, ada, root, reply, typing }
}

describe('typing', () => {
  it('lists who is typing in a thread, whoever started first first, until they post there or their lease runs out', async () => {
    const { julian, ada, root, reply, typing } = await setup()
    expect(await typing()).toMatchObject({ typing: [], cursor: expect.any(String) })

    // By any message of the thread, with what it's doing.
    expect(await julian('POST', `/messages/${reply}/typing`, { status: '  reading the logs…  ', lease: 30 })).toMatchObject({ status: 200, body: { targets: [] } })
    expect((await typing()).typing).toEqual([
      { thread: root, channel: 'work', actor: { id: 'vercel:user:u_julian', kind: 'person', handle: 'u_julian', name: 'u_julian', avatar: null }, status: 'reading the logs…' },
    ])
    await ada('POST', `/messages/${root}/typing`, { lease: 1 })
    // Saying so again keeps one entry, in its place, with what was said last.
    await julian('POST', `/messages/${root}/typing`, { lease: 30 })
    const both = (await typing(ada)).typing
    expect(both.map((one) => [one.actor.id, one.status])).toEqual([
      ['vercel:user:u_julian', undefined],
      ['vercel:user:u_ada', undefined],
    ])

    // A lease of one second ends on its own.
    await sleep(1100)
    expect((await typing()).typing.map((one) => one.actor.id)).toEqual(['vercel:user:u_julian'])
    // Someone else's post ends nobody's typing; one's own does.
    await ada('POST', '/messages', { re: root, text: 'it was the cache' })
    expect((await typing()).typing).toHaveLength(1)
    await julian('POST', '/messages', { re: root, text: 'thanks' })
    expect((await typing()).typing).toEqual([])
    // None of it is in the log.
    expect(JSON.stringify((await julian('GET', '/events?after=0&all=1')).body.events)).not.toContain('typing')
  })

  it('takes a lease of one second to two minutes, and a typing in a thread only', async () => {
    const { julian, root } = await setup()
    for (const lease of [0, 121, 1.5, '30']) expect((await julian('POST', `/messages/${root}/typing`, { lease })).status, String(lease)).toBe(400)
    expect((await julian('POST', `/messages/${root}/typing`, { lease: 120 })).status).toBe(200)
    expect((await julian('POST', '/messages/999/typing', {})).status).toBe(404)
  })

  it('holds a read after a list until the list is another: someone starts, says something else, or their time runs out', async () => {
    const { julian, ada, root, typing } = await setup()
    const empty = (await typing()).cursor

    // Nothing changes: the read is held for as long as it asked, and answers the list it has.
    const held = await timed(julian('GET', `/typing?after=${empty}&wait=0.4`))
    expect(held.took).toBeGreaterThanOrEqual(350)
    expect(held.answer.body).toEqual({ typing: [], cursor: empty })

    // Someone starts: the read answers then.
    const starts = timed(julian('GET', `/typing?after=${empty}&wait=10`))
    await sleep(150)
    await ada('POST', `/messages/${root}/typing`, { status: 'writing a fix', lease: 2 })
    const started = await starts
    expect(started.took).toBeLessThan(2000)
    expect(started.answer.body.typing).toMatchObject([{ thread: root, actor: { id: 'vercel:user:u_ada' }, status: 'writing a fix' }])
    const writing = started.answer.body.cursor
    expect(writing).not.toBe(empty)

    // Saying the same again changes nothing a reader sees: a read after it stays held.
    const renewed = timed(julian('GET', `/typing?after=${writing}&wait=0.4`))
    await ada('POST', `/messages/${root}/typing`, { status: 'writing a fix', lease: 2 })
    expect((await renewed).took).toBeGreaterThanOrEqual(350)

    // Saying something else does.
    const says = timed(julian('GET', `/typing?after=${writing}&wait=10`))
    await sleep(50)
    await ada('POST', `/messages/${root}/typing`, { status: 'running the tests', lease: 1 })
    const said = await says
    expect(said.took).toBeLessThan(2000)
    expect(said.answer.body.typing).toMatchObject([{ status: 'running the tests' }])

    // And so does its time running out, with nobody writing anything.
    const ends = await timed(julian('GET', `/typing?after=${said.answer.body.cursor}&wait=10`))
    expect(ends.took).toBeGreaterThanOrEqual(600)
    expect(ends.took).toBeLessThan(3000)
    expect(ends.answer.body).toEqual({ typing: [], cursor: empty })

    // A cursor that isn't this list's is answered at once, as a read with none is.
    expect((await timed(julian('GET', `/typing?after=${writing}&wait=10`))).took).toBeLessThan(500)
    expect((await timed(julian('GET', '/typing?wait=10'))).took).toBeLessThan(500)
  })

  it('answers a held read when the time left gets shorter: the same said again with a shorter lease ends at the new time', async () => {
    const { julian, ada, root, typing } = await setup()
    const empty = (await typing()).cursor
    await ada('POST', `/messages/${root}/typing`, { status: 'reading', lease: 30 })
    const held = timed(julian('GET', `/typing?after=${(await typing()).cursor}&wait=10`))
    await sleep(100)
    await ada('POST', `/messages/${root}/typing`, { status: 'reading', lease: 1 })
    const cut = await held
    expect(cut.took).toBeGreaterThanOrEqual(900)
    expect(cut.took).toBeLessThan(4000)
    expect(cut.answer.body).toEqual({ typing: [], cursor: empty })
  })

  it('lists one channel, or a channel and what is under it', async () => {
    const { julian, root, typing } = await setup()
    const under = (await julian('POST', '/messages', { channel: 'work/infra', text: 'the runner is slow' })).body.message.id
    const apart = (await julian('POST', '/messages', { channel: 'workshop', text: 'slides' })).body.message.id
    for (const id of [root, under, apart]) await julian('POST', `/messages/${id}/typing`, { lease: 30 })
    const channels = async (query: string) => (await typing(julian, query)).typing.map((one) => one.channel)
    expect(await channels('')).toEqual(['work', 'work/infra', 'workshop'])
    expect(await channels('?channel=work')).toEqual(['work'])
    expect(await channels('?channel=work/')).toEqual(['work', 'work/infra'])
    expect(await channels('?channel=nowhere')).toEqual([])
    expect((await julian('GET', '/typing?channel=Not%20A%20Channel')).status).toBe(400)
  })

  it('gives a handle every list as it changes, and an empty one while the board cannot be read', async () => {
    const { team, ada, root } = await setup()
    let down = false
    const states: EventsState[] = []
    const token = await personToken('u_julian')
    const handle = board({
      backend: http(BOARD_URL, {
        fetch: bearer(async (input, init) => {
          if (down) throw new TypeError('fetch failed')
          return team.fetch(new Request(input, init))
        }, async () => token),
      }),
    }).as(null)
    const stop = new AbortController()
    const lists = handle.listTyping({ channel: 'work' }, { signal: stop.signal, onState: (state) => states.push(state) })
    const who = (typing: TypingView[] | undefined) => typing?.map((one) => [one.actor.handle, one.status])
    try {
      expect((await lists.next()).value).toEqual([])
      // Held until someone types, then told.
      const next = lists.next()
      await handle.typing(root, 'reading', { lease: 30 })
      expect(who((await next).value)).toEqual([['u_julian', 'reading']])
      await ada('POST', `/messages/${root}/typing`, { lease: 30 })
      expect(who((await lists.next()).value)).toEqual([['u_julian', 'reading'], ['u_ada', undefined]])
      expect(states).toEqual(['live'])

      // The board can't be read: whoever was typing can't be known to be, so the list is empty.
      down = true
      expect((await lists.next()).value).toEqual([])
      expect(states).toEqual(['live', 'retrying'])
      // And back, after it asks again: the list as it is.
      down = false
      expect(who((await lists.next()).value)).toEqual([['u_julian', 'reading'], ['u_ada', undefined]])
      expect(states).toEqual(['live', 'retrying', 'live'])
    } finally {
      stop.abort()
      await lists.return(undefined)
    }
  })

  it("stops a handle's read of who is typing when its signal aborts, and says what a board that keeps none answered", async () => {
    const { team } = await setup()
    const stop = new AbortController()
    const lists = team.listTyping({}, { signal: stop.signal })
    expect((await lists.next()).value).toEqual([])
    const held = lists.next()
    stop.abort()
    expect(await held).toEqual({ value: undefined, done: true })

    // A board from before typing was kept, mounted with no base path, answers a GET it doesn't know with its discovery.
    const old = board({ backend: http(BOARD_URL, { fetch: async () => Response.json({ board: '0.70.0' }) }) }).as(null)
    await expect(old.listTyping().next()).rejects.toMatchObject({ status: 501, code: 'not_supported' })
  })
})
