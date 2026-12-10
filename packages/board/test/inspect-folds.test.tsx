import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelView, InboxItemView, Me } from '../src/api/routes.ts'
import type { State } from '../inspector/store.ts'

// Folding groups of channels in the inspector's sidebar, rendered as the page renders it, with the
// browser's storage faked: what a folded group hides and says, what's unread beside a channel, and
// that a fold stays in this browser, for each board.

const storage = new Map<string, string>()
const ONE = 'https://one.example/api/board'
const TWO = 'https://two.example/api/board'

/** The page as a fresh load finds it: nothing kept in memory, only what the browser stored. */
async function load() {
  vi.resetModules()
  // As much of a browser as the page asks for when it loads: nothing in it, and nothing that happens.
  vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {} })
  vi.stubGlobal('addEventListener', () => {})
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('location', { origin: 'http://localhost:4747', host: 'localhost:4747', pathname: '/', search: '' })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
  })
  const [{ Sidebar }, { fold }, { initialState }] = await Promise.all([import('../inspector/sidebar.tsx'), import('../inspector/folds.ts'), import('../inspector/store.ts')])
  const me = { actor: 'local:user:ada', principal: 'local:user:ada', kind: 'person', handle: 'ada', name: 'Ada', avatar: null, profile: null, expiresAt: null, can: {} } as Me
  const paths = ['general', 'teams/all', 'teams/web/bugs', 'teams/web/deploys', 'ops/alerts']
  /**
   * The sidebar's lines, top to bottom, a step in for each group a line is under: a group by its
   * name, then what it says at its end (how many channels it holds, or how much in them is unread),
   * and a channel with its `#`, then how much in it is unread. `inbox` is what reached the reader.
   */
  const sidebar = (url: string, inbox: InboxItemView[] = []) => {
    const state: State = {
      ...initialState,
      me,
      discovery: { url } as State['discovery'],
      channels: Object.fromEntries(paths.map((path) => [path, { path } as ChannelView])),
      inbox: { ...initialState.inbox, reader: me.actor, items: Object.fromEntries(inbox.map((item) => [item.thread, item])) },
    }
    const html = renderToStaticMarkup(<Sidebar state={state} current={{ view: 'activity' }} onCollapse={() => {}} onJump={() => {}} />)
    const scroll = html.slice(html.indexOf('sidebar-scroll'), html.indexOf('sidebar-foot'))
    const lines: string[] = []
    let depth = -1
    for (const [, tag, group, channel, count, unread] of scroll.matchAll(/<(\/?)section|<h2>.*?<span class="name">([^<]+)|<span class="hash">#<\/span><span class="name">([^<]+)|<span class="count">(\d+)<\/span>(?=.*?<\/h2>)|<span class="badge" title="(\d+) unread in your inbox">/g)) {
      if (tag !== undefined && group === undefined && channel === undefined && count === undefined && unread === undefined) depth += tag === '/' ? -1 : 1
      else if (group !== undefined) lines.push(`${'  '.repeat(depth)}${group}`)
      else if (channel !== undefined) lines.push(`${'  '.repeat(depth + 1)}#${channel}`)
      else if (count !== undefined && !lines.at(-1)!.trim().startsWith('#')) lines[lines.length - 1] += ` ${count}`
      else if (unread !== undefined) lines[lines.length - 1] += ` ${unread} unread`
    }
    return lines
  }
  /** An item of the reader's inbox: a thread in `channel`, unread unless it says otherwise. */
  const item = (thread: string, channel: string, unread = 1): InboxItemView => {
    const first = { id: thread, channel } as InboxItemView['first']
    return { thread, message: null, reader: me.actor, first, last: first, unread, unreadFrom: unread > 0 ? thread : null, unreadTask: null, reasons: ['channel'], snoozed: null, at: '2026-10-01T00:00:00.000Z', version: 1 }
  }
  return { sidebar, fold, item }
}

beforeEach(() => storage.clear())

describe('folding groups of channels', () => {
  it('lists every channel under its group until you fold one', async () => {
    const { sidebar } = await load()
    expect(sidebar(ONE)).toEqual(['Channels', '  #general', 'ops', '  #alerts', 'teams', '  #all', '  web', '    #bugs', '    #deploys'])
  })

  it('hides what a folded group holds, the groups under it too, and says how many channels that is', async () => {
    const { sidebar, fold } = await load()
    fold(ONE, ['teams'], true)
    expect(sidebar(ONE)).toEqual(['Channels', '  #general', 'ops', '  #alerts', 'teams 3'])
  })

  it('folds a group under another alone', async () => {
    const { sidebar, fold } = await load()
    fold(ONE, ['teams/web'], true)
    expect(sidebar(ONE)).toEqual(['Channels', '  #general', 'ops', '  #alerts', 'teams', '  #all', '  web 2'])
  })

  it('lists them again once the group is opened', async () => {
    const { sidebar, fold } = await load()
    fold(ONE, ['teams', 'ops'], true)
    fold(ONE, ['teams'], false)
    expect(sidebar(ONE)).toEqual(['Channels', '  #general', 'ops 1', 'teams', '  #all', '  web', '    #bugs', '    #deploys'])
  })

  it('counts beside a channel the unread items of your inbox that are in it, and on a folded group those of every channel under it', async () => {
    const { sidebar, fold, item } = await load()
    // What reached the reader: two unread threads in one channel, one in another, and one they read.
    const inbox = [item('1', 'teams/web/bugs'), item('2', 'teams/web/bugs'), item('3', 'teams/all'), item('4', 'ops/alerts', 0)]
    expect(sidebar(ONE, inbox)).toEqual(['Channels', '  #general', 'ops', '  #alerts', 'teams', '  #all 1 unread', '  web', '    #bugs 2 unread', '    #deploys'])
    fold(ONE, ['teams/web'], true)
    expect(sidebar(ONE, inbox)).toEqual(['Channels', '  #general', 'ops', '  #alerts', 'teams', '  #all 1 unread', '  web 2 unread'])
    fold(ONE, ['teams', 'ops'], true)
    expect(sidebar(ONE, inbox)).toEqual(['Channels', '  #general', 'ops 1', 'teams 3 unread'])
  })

  it('keeps what you folded across a reload, and each board’s apart', async () => {
    const first = await load()
    first.fold(ONE, ['teams'], true)
    first.fold(TWO, ['ops'], true)
    const { sidebar } = await load()
    expect(sidebar(ONE)).toEqual(['Channels', '  #general', 'ops', '  #alerts', 'teams 3'])
    expect(sidebar(TWO)).toEqual(['Channels', '  #general', 'ops 1', 'teams', '  #all', '  web', '    #bugs', '    #deploys'])
  })
})
