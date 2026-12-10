import type { InboxItemView, MessageView } from '@vercel/board'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Me } from '../src/api/routes.ts'
import { initialState, itemKind, type State } from '../inspector/store.ts'
import { flat } from '../inspector/words.ts'

// What a row of the inspector's inbox says of its item: who wrote last in it and what, then why
// it's there and where.

const NOW = Date.parse('2026-12-08T12:00:00.000Z')

const message = (id: string, text: string, more: Partial<MessageView> = {}) =>
  ({ id, channel: 'web', re: null, text, labels: {}, reactions: [], attachments: [], author: { name: id.startsWith('grace') ? 'Grace Hopper' : 'Ada Lovelace' }, by: { actor: 'a', principal: 'p', profile: null }, createdAt: '2026-12-08T11:00:00.000Z', ...more }) as unknown as MessageView

const item = (first: MessageView, last: MessageView, more: Partial<InboxItemView> = {}): InboxItemView => ({
  thread: first.id,
  message: null,
  reader: 'local:user:ada',
  first,
  last,
  unread: 0,
  unreadFrom: null,
  unreadTask: null,
  reasons: ['thread'],
  snoozed: null,
  at: last.createdAt,
  version: 1,
  ...more,
})

describe("a row of the inspector's inbox", () => {
  it('names one reason its item is there: a mention first, then its task, one you added, a thread you follow, and its channel last', () => {
    expect(itemKind({ reasons: ['channel', 'thread', 'mention'] })).toBe('mention')
    expect(itemKind({ reasons: ['task', 'mention'] })).toBe('mention')
    expect(itemKind({ reasons: ['added', 'thread', 'task'] })).toBe('task')
    expect(itemKind({ reasons: ['thread', 'added'] })).toBe('added')
    expect(itemKind({ reasons: ['channel', 'thread'] })).toBe('thread')
    expect(itemKind({ reasons: ['channel'] })).toBe('channel')
    // The board gave none: the row says where, and no why.
    expect(itemKind({ reasons: [] })).toBe(null)
  })

  it('shows a message as its words on one run, whatever lines they were written on, without the marks nothing there renders', () => {
    expect(flat('the og image is broken\n\n  on /pricing:\tit 404s ')).toBe('the og image is broken on /pricing: it 404s')
    expect(flat("## Merged\n**It's live**: `GET /v1/invoices?limit=101` answers 400")).toBe("Merged It's live: GET /v1/invoices?limit=101 answers 400")
    // A `#` that isn't a heading's is the text's own.
    expect(flat('see #428 and\n#429')).toBe('see #428 and #429')
    expect(flat(' \n ')).toBe('')
  })

  it("says who wrote last and what, then why it's there and where, with its thread's name unless that's what was said", async () => {
    vi.resetModules()
    // As much of a browser as the page asks for when it loads: nothing in it, and nothing that happens.
    vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {} })
    vi.stubGlobal('addEventListener', () => {})
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('location', { origin: 'http://localhost:4747', host: 'localhost:4747', pathname: '/', search: '' })
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    const { InboxRow } = await import('../inspector/inbox.tsx')
    const me = { actor: 'local:user:ada', principal: 'local:user:ada', kind: 'person', handle: 'ada', name: 'Ada', avatar: null, profile: null, expiresAt: null, can: {} } as Me
    const state: State = { ...initialState, me, inbox: { ...initialState.inbox, reader: me.actor } }
    /** A row as it reads, a part to a line: who, what was said, why and where, and how many are unread. */
    const row = (of: InboxItemView) => {
      const html = renderToStaticMarkup(<InboxRow item={of} state={state} names={{}} now={NOW} open={false} unread={() => {}} />)
      const part = (name: string) => (html.match(new RegExp(`<span class="${name}"[^>]*>(.*?)</span>`))?.[1] ?? '').replace(/<svg.*?<\/svg>|<[^>]+>/g, '')
      return { who: part('who'), said: part('inbox-said'), where: part('inbox-where'), unread: html.match(/class="count"[^>]*>([^<]+)/)?.[1] ?? null, lit: html.includes('inbox-item unread') }
    }
    const start = message('ada-1', '## The og image is **cropped**\nat 390px')
    const reply = message('grace-2', 'fixed in `og.tsx`:\nit read the wrong width', { re: 'ada-1' })

    // A thread with a reply: the reply is what's said, and the thread is named after where.
    expect(row(item(start, reply, { reasons: ['channel', 'mention'], unread: 2, unreadFrom: 'grace-2' }))).toEqual({
      who: 'Grace Hopper',
      said: 'fixed in og.tsx: it read the wrong width',
      where: 'mention in #web · The og image is cropped',
      unread: '2',
      lit: true,
    })
    // A thread nobody answered: its start is what's said, so it isn't named again.
    expect(row(item(start, start))).toEqual({ who: 'Ada Lovelace', said: 'The og image is cropped at 390px', where: 'thread in #web', unread: null, lit: false })
    // One that's there for its channel is told by the channel alone, and a count past two digits is cut.
    expect(row(item(start, start, { reasons: ['channel'], unread: 120 }))).toMatchObject({ where: '#web', unread: '99+' })
    // One that's there for its task says so, and what the task did while that's unread: it counts as one more thing to read.
    expect(row(item(start, start, { reasons: ['task'] }))).toMatchObject({ where: 'task in #web', unread: null, lit: false })
    expect(row(item(start, start, { reasons: ['task'], unreadTask: 'assigned' }))).toMatchObject({ where: 'assigned · task in #web', unread: '1', lit: true })
    expect(row(item(start, reply, { reasons: ['mention', 'task'], unreadTask: 'ready', unread: 2, unreadFrom: 'grace-2' }))).toMatchObject({ where: 'ready · mention in #web · The og image is cropped', unread: '3', lit: true })
    // A snoozed one says when it's back, where it would say why.
    expect(row(item(start, start, { reasons: ['added'], snoozed: '2026-12-08T15:00:00.000Z' })).where).toBe('back in 3h · #web')
    // A message that says nothing is told by its files, and a removed one says so.
    expect(row(item(start, message('grace-3', '', { re: 'ada-1', attachments: [{ name: 'og.png' }] } as Partial<MessageView>))).said).toBe('og.png')
    expect(row(item(start, message('grace-4', 'oops', { re: 'ada-1', deleted: true } as Partial<MessageView>))).said).toBe('message removed')
  })
})
