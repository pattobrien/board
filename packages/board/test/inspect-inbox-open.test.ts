import type { InboxItemView } from '@vercel/board'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createBoardClient, type BoardClient } from '../src/client/client.ts'
import { BOARD_URL, personToken, testBoard } from './harness.ts'

// What opening an item of the inbox does, as the page runs it: its data module on the inspector's
// proxy, which here is a board in this process, with Ada's credentials added as the proxy adds
// them. Opening reads the item, and what its reader asks of it next can come before the board has
// answered that read.

const team = testBoard()
const ADA = 'vercel:user:u_ada'
const SCOUT = `${ADA}+scout`

/** Holds the next read of an item that opening asks for until it settles: a board slow to answer. */
let slow: Promise<void> | null = null
/** What the board answered each write to an inbox, in the order it answered: Ada's own, or with `as a profile`, the one of the profile the page read as. */
const answered: [string, number][] = []

let page: typeof import('../inspector/board.ts')
let store: typeof import('../inspector/store.ts')
let grace: BoardClient
/** Ada herself, somewhere else: another tab, the CLI. */
let elsewhere: BoardClient

const handle = async (user: string) =>
  createBoardClient({ url: BOARD_URL, token: await personToken(user), fetch: ((input: RequestInfo | URL, init?: RequestInit) => team.fetch(new Request(input, init))) as typeof globalThis.fetch, profile: null })

beforeAll(async () => {
  const token = await personToken('u_ada')
  vi.stubGlobal('document', { querySelector: () => null, visibilityState: 'visible' })
  vi.stubGlobal('location', { origin: 'http://127.0.0.1:4747' })
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0))
  vi.stubGlobal('addEventListener', () => {})
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  // The proxy: the board's API under /board, with the credentials of whoever runs the inspector.
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const path = url.pathname.slice('/board'.length)
    const headers = new Headers(request.headers)
    headers.set('authorization', `Bearer ${token}`)
    const body = request.method === 'GET' ? undefined : await request.arrayBuffer()
    const own = !headers.has('x-board-profile')
    const write = request.method === 'POST' && path.startsWith('/me/inbox/') ? path.slice('/me/inbox/'.length) : null
    if (own && write === 'read' && slow !== null && JSON.parse(new TextDecoder().decode(body)).unread !== true) {
      const held = slow
      slow = null
      await held
    }
    const response = await team.fetch(new Request(`${BOARD_URL}${path}${url.search}`, { method: request.method, headers, ...(body?.byteLength ? { body } : {}), signal: request.signal }))
    if (write !== null) answered.push([own ? write : `${write} as a profile`, response.status])
    return response
  })
  grace = await handle('u_grace')
  elsewhere = await handle('u_ada')
  page = await import('../inspector/board.ts')
  store = await import('../inspector/store.ts')
  // As the page's entry does: the handle `vb inspect` sets up, on its proxy.
  const entry = (await import('../src/inspect/entry.ts')).entry()
  page.connect(entry.team, { shared: entry.shared })
  await page.boot()
})

/** A thread's item as the page holds it, or the item of a reply that's in the inbox by itself. */
const item = (thread: string, message: string | null = null) => Object.values(page.getState().inbox.items).find((one) => one.thread === thread && one.message === message && one.reader === page.getState().inbox.reader)
/** How much of it is unread, as the page holds it: null when it holds none. */
const held = (thread: string, message: string | null = null) => item(thread, message)?.unread ?? null
/** The same, as the board says, read from somewhere else. */
const kept = async (thread: string, message: string | null = null) => (await elsewhere.inbox.items()).items.find((one) => one.thread === thread && one.message === message)?.unread ?? null
/** A thread that mentions Ada, in her inbox as the page holds it, and a board that holds its next read until `answer` is called. */
const arrived = async (text: string) => {
  const root = await grace.post('dev', `${text} @[${ADA}]`)
  await vi.waitFor(() => expect(held(root.id)).toBe(1))
  let answer!: () => void
  slow = new Promise((resolve) => (answer = resolve))
  answered.length = 0
  return { id: root.id, answer }
}

describe("opening an item of the inspector's inbox", () => {
  it("keeps it among the unread ones while it's open, though opening read it", () => {
    const made = (thread: string, unread: number, at: string, more: Partial<InboxItemView> = {}) => ({ reader: ADA, thread, message: null, unread, snoozed: null, at: `2026-12-08T${at}:00.000Z`, ...more }) as unknown as InboxItemView
    const items = [made('msg_a', 0, '12:02'), made('msg_b', 1, '12:01'), made('msg_c', 0, '12:00'), made('msg_d', 0, '11:59', { snoozed: '2026-12-10T00:00:00.000Z' })]
    const state = { ...store.initialState, inbox: { ...store.initialState.inbox, reader: ADA, items: Object.fromEntries(items.map((one) => [store.itemKey(one), one])) } }
    const now = Date.parse('2026-12-08T12:05:00.000Z')
    const unread = (open: { thread: string; message: string | null } | null) => store.inboxRows(state, 'unread', now, open).map((row) => row.thread)
    expect(unread(null)).toEqual(['msg_b'])
    // The one that's open, where it was in the list: the others it read before aren't back.
    expect(unread({ thread: 'msg_a', message: null })).toEqual(['msg_a', 'msg_b'])
    expect(unread({ thread: 'msg_c', message: null })).toEqual(['msg_b', 'msg_c'])
    // One that's snoozed is in its own list, open or not, and the other lists take nothing from what's open.
    expect(unread({ thread: 'msg_d', message: null })).toEqual(['msg_b'])
    expect(store.inboxRows(state, 'read', now, { thread: 'msg_b', message: null }).map((row) => row.thread)).toEqual(['msg_a', 'msg_c'])
    // One whose task did something its reader hasn't seen is unread, with no message new in it.
    const tasked = made('msg_e', 0, '11:58', { unreadTask: 'ready' })
    const with_ = { ...state, inbox: { ...state.inbox, items: { ...state.inbox.items, [store.itemKey(tasked)]: tasked } } }
    expect(store.inboxRows(with_, 'unread', now).map((row) => row.thread)).toEqual(['msg_b', 'msg_e'])
    expect(store.inboxRows(with_, 'read', now).map((row) => row.thread)).toEqual(['msg_a', 'msg_c'])
  })

  it("unread for what its task did alone, it's kept unread with nothing written, and opening it reads that", async () => {
    // A task that waits on another, in a thread its reader follows: nothing is written to them when it turns ready.
    const { task: first } = await grace.tasks.create('dev', { text: 'a task to do first' })
    const { task: root } = await grace.tasks.create('dev', { text: 'a task that waits for it', needs: [first.id] })
    await elsewhere.inbox.follow({ thread: root.id })
    await (await grace.tasks.claim(first.id, { lease: 60 })).complete()
    await vi.waitFor(() => expect(item(root.id)?.unreadTask).toBe('ready'))
    expect(held(root.id)).toBe(0)
    answered.length = 0
    // Nothing read it, and it's unread as it is: keeping it so asks the board nothing.
    await page.keepUnread(root.id, root.id)
    expect(answered).toEqual([])
    expect(item(root.id)).toMatchObject({ unread: 0, unreadTask: 'ready' })
    // Opening reads what the task did, as it reads a message.
    expect(await page.readOpened(root.id)).toBe(true)
    await vi.waitFor(() => expect(item(root.id)?.unreadTask ?? null).toBe(null))
    expect((await elsewhere.inbox.items()).items.find((one) => one.thread === root.id)).toMatchObject({ unread: 0, unreadTask: null })
  })

  it('reads it on the board, and puts it back to unread from where it was new when its reader keeps it', async () => {
    const { id, answer } = await arrived('the deploy is stuck')
    answer()
    expect(await page.readOpened(id)).toBe(true)
    expect([held(id), await kept(id)]).toEqual([0, 0])
    await page.keepUnread(id, id)
    expect([held(id), await kept(id)]).toEqual([1, 1])
    // One that opening never read is as it was: nothing is written for it.
    answered.length = 0
    await page.keepUnread(id, id)
    expect(answered).toEqual([])
  })

  it('kept unread before the board answered its read, ends unread: the read is waited for, so the board is told that last', async () => {
    const { id, answer } = await arrived('the cache is cold')
    const read = page.readOpened(id)
    // The page still holds it unread: the read hasn't answered.
    const keeping = page.keepUnread(id, id)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(answered).toEqual([])
    answer()
    await Promise.all([read, keeping])
    expect(answered).toEqual([
      ['read', 200],
      ['read', 200],
    ])
    expect([held(id), await kept(id)]).toEqual([1, 1])
  })

  it('removed before the board answered its read, is taken out with nothing refused: the read goes first', async () => {
    const { id, answer } = await arrived('the logs are empty')
    const read = page.readOpened(id)
    const removing = page.removeFromInbox(item(id)!)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(answered).toEqual([])
    answer()
    await Promise.all([read, removing])
    // A read after the remove would be of an item that isn't there, which the board refuses.
    expect(answered).toEqual([
      ['read', 200],
      ['remove', 200],
    ])
    expect([held(id), await kept(id)]).toEqual([null, null])
  })

  it("kept unread from a reply that's in the inbox by itself too, it's the thread's item that's unread again, from that reply, and the reply's own is as it was", async () => {
    // A thread Ada read and answered, then a reply to it that's new, which she saved by itself and read there.
    const { id, answer } = await arrived('the build is red')
    answer()
    expect(await page.readOpened(id)).toBe(true)
    await elsewhere.reply(id, 'looking')
    const reply = await grace.reply(id, 'it was the lockfile')
    await vi.waitFor(() => expect(held(id)).toBe(1))
    await elsewhere.inbox.add(reply.id)
    await elsewhere.inbox.mark(reply.id, { unread: false })
    await vi.waitFor(() => expect(held(id, reply.id)).toBe(0))
    expect(item(id)?.unreadFrom).toBe(reply.id)
    // Opened, as the page opens one: its thread is read with it.
    await page.loadThread(id)
    expect(await page.readOpened(id)).toBe(true)
    expect([held(id), await kept(id)]).toEqual([0, 0])
    await page.keepUnread(id, reply.id)
    // The reply's ID names its own item, so the thread's is marked from Ada's answer before it: what's unread is what was.
    expect([held(id), await kept(id), item(id)?.unreadFrom]).toEqual([1, 1, reply.id])
    expect([held(id, reply.id), await kept(id, reply.id)]).toEqual([0, 0])
  })

  it("kept unread from such a reply with nothing of its reader's before it, what others wrote before it is unread again too", async () => {
    const { id, answer } = await arrived('the tests are flaky')
    answer()
    expect(await page.readOpened(id)).toBe(true)
    const reply = await grace.reply(id, 'only on the new runner')
    await vi.waitFor(() => expect(held(id)).toBe(1))
    await elsewhere.inbox.add(reply.id)
    await elsewhere.inbox.mark(reply.id, { unread: false })
    await vi.waitFor(() => expect(held(id, reply.id)).toBe(0))
    await page.loadThread(id)
    expect(await page.readOpened(id)).toBe(true)
    await page.keepUnread(id, reply.id)
    // The nearest message that names the thread's item is its root, which Grace wrote: one more than was new.
    expect([held(id), await kept(id), item(id)?.unreadFrom]).toEqual([2, 2, id])
    expect([held(id, reply.id), await kept(id, reply.id)]).toEqual([0, 0])
  })

  it('marks a thread from the nearest message before that names its item, and any other item from the message asked', () => {
    const message = (id: string, re: string | null, minute: number) => ({ id, re, channel: 'dev', text: id, at: `2026-12-08T12:${String(minute).padStart(2, '0')}:00.000Z`, by: { actor: 'vercel:user:u_grace' } })
    const messages = [message('msg_a', null, 0), message('msg_b', 'msg_a', 1), message('msg_c', 'msg_a', 2), message('msg_d', 'msg_a', 3)]
    const thread = { reader: ADA, thread: 'msg_a', message: null }
    const saved = (id: string) => ({ ...thread, message: id })
    const state = (own: string[]) =>
      ({
        ...store.initialState,
        messages: Object.fromEntries(messages.map((one) => [one.id, one])),
        inbox: { ...store.initialState.inbox, reader: ADA, items: Object.fromEntries([thread, ...own.map(saved)].map((one) => [store.itemKey(one), one])) },
      }) as unknown as import('../inspector/store.ts').State
    // No item of its own: the message itself.
    expect(store.unreadAnchor(state(['msg_c']), thread, 'msg_d')).toBe('msg_d')
    // Its own, and the one before it too: the one before those.
    expect(store.unreadAnchor(state(['msg_c', 'msg_d']), thread, 'msg_d')).toBe('msg_b')
    // Every reply up to it: the root, which is never an item by itself.
    expect(store.unreadAnchor(state(['msg_b', 'msg_c', 'msg_d']), thread, 'msg_d')).toBe('msg_a')
    // A reply's own item is marked by its own ID.
    expect(store.unreadAnchor(state(['msg_d']), saved('msg_d'), 'msg_d')).toBe('msg_d')
  })

  it("kept unread, then a profile picked before the board answered: it's the inbox it was asked in that's written, and the profile's holds nothing of it", async () => {
    const { id, answer } = await arrived('the queue is backing up')
    const read = page.readOpened(id)
    const keeping = page.keepUnread(id, id)
    expect(await page.setProfile({ name: 'scout' })).toBe(true)
    await vi.waitFor(() => expect(page.getState().inbox).toMatchObject({ reader: SCOUT, older: { all: null } }))
    answer()
    await Promise.all([read, keeping])
    // Both were Ada's own: written with no profile, and answered.
    expect(answered).toEqual([
      ['read', 200],
      ['read', 200],
    ])
    expect(await kept(id)).toBe(1)
    // The page shows the profile's inbox now, and nothing of Ada's went into it.
    expect(Object.values(page.getState().inbox.items).filter((item) => item.reader !== SCOUT)).toEqual([])
    expect(await page.setProfile(null)).toBe(true)
    await vi.waitFor(() => expect(held(id)).toBe(1))
  })

  it("leaves a read that's still on its way to the reader who asked it: what a profile picked since asks of its own item doesn't wait for it", async () => {
    // A board reaches a profile it has met: once scout has written, a mention of it arrives.
    expect(await page.setProfile({ name: 'scout' })).toBe(true)
    await page.send({ channel: 'general', re: null, text: 'hello', noSync: false, labels: {} })
    expect(await page.setProfile(null)).toBe(true)
    await vi.waitFor(() => expect(page.getState().inbox).toMatchObject({ reader: ADA, older: { all: null } }))
    // One thread, in both inboxes.
    const { id, answer } = await arrived(`who takes the pager? @[${SCOUT}]`)
    const read = page.readOpened(id)
    expect(await page.setProfile({ name: 'scout' })).toBe(true)
    await vi.waitFor(() => expect(held(id)).toBe(1))
    // Scout's item was never read, so keeping it unread is nothing to write, and it says so at once.
    const waited = await Promise.race([page.keepUnread(id, id).then(() => 'answered'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 50))])
    expect(waited).toBe('answered')
    answer()
    await read
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(answered).toEqual([['read', 200]])
    expect(held(id)).toBe(1)
    expect(await page.setProfile(null)).toBe(true)
  })
})
