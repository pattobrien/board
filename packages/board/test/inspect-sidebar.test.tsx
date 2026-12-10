import type { InboxItemView, MessageView } from '@vercel/board'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ChannelView, Me } from '../src/api/routes.ts'
import { initialState, itemKey, threadsHeld, type State } from '../inspector/store.ts'
import { unmarked } from '../inspector/words.ts'

// What the inspector's sidebar lists: the board's views, each by its name after its mark, and
// under a channel its latest threads, from what the page already holds, each by its first line as
// it reads.

const message = (id: string, channel: string, at: string, more: Partial<MessageView> = {}) =>
  ({ id, channel, re: null, text: id, labels: {}, reactions: [], attachments: [], by: { actor: 'a', principal: 'p', profile: null }, createdAt: `2026-12-08T${at}:00.000Z`, ...more }) as unknown as MessageView

const holding = (...messages: MessageView[]): State => ({ ...initialState, messages: Object.fromEntries(messages.map((m) => [m.id, m])) })

const ids = (held: Map<string, MessageView[]>) => Object.fromEntries([...held].map(([channel, roots]) => [channel, roots.map((root) => root.id)]))

/** The page as a fresh load finds it, in as much of a browser as it asks for when it loads: nothing in it but what `storage` kept, and nothing that happens. */
async function load(storage = new Map<string, string>(), search = '') {
  vi.resetModules()
  vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {} })
  vi.stubGlobal('addEventListener', () => {})
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('location', { origin: 'http://localhost:4747', host: 'localhost:4747', pathname: '/c/web', search })
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) })
  const [{ Sidebar }, { fold }] = await Promise.all([import('../inspector/sidebar.tsx'), import('../inspector/folds.ts')])
  return { Sidebar, fold }
}

const ADA = { actor: 'local:user:ada', principal: 'local:user:ada', kind: 'person', handle: 'ada', name: 'Ada', avatar: null, profile: null, expiresAt: null, can: {} } as Me

describe("the board's views in the sidebar", () => {
  it('names each with a capital, after its mark, and says who you post as at its foot', async () => {
    const { Sidebar } = await load()
    const sidebar = (me: Me) => renderToStaticMarkup(<Sidebar state={{ ...initialState, me, inbox: { ...initialState.inbox, reader: me.actor } }} current={{ view: 'inbox' }} onCollapse={() => {}} onJump={() => {}} />)
    /** The views, top to bottom: each by its name, after `*` where a mark is drawn before it. */
    const views = (html: string) => [...html.matchAll(/<a[^>]*class="item view[^"]*"[^>]*>(<svg\b.*?<\/svg>)?<span class="name">([^<]+)/g)].map(([, mark, name]) => `${mark ? '* ' : ''}${name}`)
    expect(views(sidebar(ADA))).toEqual(['* Inbox', '* Activity', '* Tasks'])
    // As yourself, the row at the foot is your name alone. As a profile, it says so.
    const as = (html: string) => html.match(/<span class="as grow">([^<]+)/)?.[1]
    expect(as(sidebar(ADA))).toBe('Ada')
    expect(as(sidebar({ ...ADA, actor: 'local:user:ada+claude', name: 'claude', profile: 'claude', via: { name: 'Ada', environment: null } }))).toBe('As claude via Ada')
  })
})

describe("a channel's threads in the sidebar", () => {
  it('lists them by where something was last written, a few to a channel', () => {
    const state = holding(
      message('old', 'web', '10:00'),
      message('newer', 'web', '11:00'),
      // A reply brings its thread to the top: it's where the talk is.
      message('old-reply', 'web', '12:00', { re: 'old' }),
      message('other', 'docs', '09:00'),
    )
    expect(ids(threadsHeld(state, 5))).toEqual({ web: ['old', 'newer'], docs: ['other'] })
    expect(ids(threadsHeld(state, 1))).toEqual({ web: ['old'], docs: ['other'] })
    expect(ids(threadsHeld(holding(), 5))).toEqual({})
  })

  it("leaves out a thread that was removed, and a reply whose thread the page doesn't hold", () => {
    const state = holding(message('kept', 'docs', '09:00'), message('gone', 'docs', '13:00', { deleted: true } as Partial<MessageView>), message('stray', 'docs', '14:00', { re: 'unloaded' }))
    expect(ids(threadsHeld(state, 5))).toEqual({ docs: ['kept'] })
  })

  it('shows them under their channel, each by its first line, until the channel folds them away', async () => {
    const { Sidebar, fold } = await load(new Map(), '?thread=old')
    const url = 'https://one.example/api/board'
    const me = ADA
    const state: State = {
      ...holding(message('old', 'web', '10:00', { text: '## The og image is **cropped**\nat 390px' }), message('newer', 'web', '11:00', { text: 'lighthouse dropped' }), message('other', 'docs', '09:00')),
      me,
      discovery: { url } as State['discovery'],
      channels: { web: { path: 'web' } as ChannelView, docs: { path: 'docs' } as ChannelView },
      inbox: { ...initialState.inbox, reader: me.actor },
    }
    /** The sidebar's channels and what's under each, top to bottom: a channel with its `#`, a thread a step in, and `>` on what's lit. */
    const lines = () => {
      const html = renderToStaticMarkup(<Sidebar state={state} current={{ view: 'channel', channel: 'web' }} onCollapse={() => {}} onJump={() => {}} />)
      return [...html.matchAll(/<(?:a|div)[^>]*class="(?:item channel|item thread)[^"]*"[^>]*>.*?(<span class="hash">#<\/span>)?<span class="name">([^<]+)/g)].map(([tag, hash, name]) => `${/aria-current|data-current/.test(tag!.slice(0, tag!.indexOf('<span'))) ? '>' : ' '}${tag!.includes('item thread') ? '  ' : ''}${hash ? '#' : ''}${name}`)
    }
    // A thread is drawn unread while its item in the inbox is: for a message that arrived, or for what its task did alone.
    const unread = (items: (Partial<InboxItemView> & { thread: string })[]) => {
      const of = (one: Partial<InboxItemView> & { thread: string }): InboxItemView => {
        const root = state.messages[one.thread]!
        return { reader: me.actor, message: null, first: root, last: root, unread: 0, unreadFrom: null, unreadTask: null, reasons: ['thread'], snoozed: null, at: root.createdAt, version: 1, ...one }
      }
      const held = Object.fromEntries(items.map(of).map((one) => [itemKey(one), one]))
      const html = renderToStaticMarkup(<Sidebar state={{ ...state, inbox: { ...state.inbox, items: held } }} current={{ view: 'channel', channel: 'web' }} onCollapse={() => {}} onJump={() => {}} />)
      return [...html.matchAll(/class="item thread unread"[^>]*>.*?<span class="name">([^<]+)/g)].map(([, name]) => name)
    }
    expect(unread([{ thread: 'old' }, { thread: 'newer', unread: 2 }, { thread: 'other', unreadTask: 'ready' }])).toEqual(['other', 'lighthouse dropped'])
    // The thread that's open is lit, under its channel, and the channel isn't.
    expect(lines()).toEqual([' #docs', '   other', ' #web', '   lighthouse dropped', '>  The og image is cropped'])
    // Folded away, the channel says where the reader is.
    fold(url, ['#web'], true)
    expect(lines()).toEqual([' #docs', '   other', '>#web'])
  })

  it('calls a thread by its first line as it reads, without the marks nothing there renders', () => {
    expect(unmarked('## The **og** image is `cropped`')).toBe('The og image is cropped')
    // A `#` with no space after it is the line's own.
    expect(unmarked('#428 broke the build')).toBe('#428 broke the build')
  })
})
