import type { ManagedSyncView } from '@vercel/board'
import { describe, expect, it, vi } from 'vitest'
import { CHANNEL_PATH_MAX, ChannelPath } from '../src/contract/schemas.ts'
import { asksMirrors, mirrorCommands, mirrorOf } from '../inspector/store.ts'

// A channel mirrored in Slack, in the inspector: which of a channel's syncs the page shows, and its
// data module asking for one, hearing it was accepted, and stopping it, on Vercel's API as the
// tests stand it in. A board that runs no syncs itself is asked once.

const sync = (id: string, channel: string, state: ManagedSyncView['state'], more: Partial<ManagedSyncView> = {}): ManagedSyncView => ({
  id,
  channel,
  source: 'slack',
  slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C1', name: 'web' },
  state,
  by: 'vercel:user:u_ada',
  createdAt: '2026-12-08T10:00:00.000Z',
  ...more,
})

/** The page's data module as a fresh load finds it, on a handle `make` makes: both from the same modules, so an error the board throws is one the page knows. */
async function load(which: 'vercel' | 'local') {
  vi.resetModules()
  // As much of a browser as the page asks for when it loads.
  vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, visibilityState: 'visible' })
  vi.stubGlobal('addEventListener', () => {})
  vi.stubGlobal('location', { origin: 'http://localhost:4747', host: 'localhost:4747', pathname: '/', search: '' })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  const [{ board }, { vercel }, { local }, { as, fakeMessageboard }, page, store] = await Promise.all([
    import('../src/server/index.ts'),
    import('../src/backend-vercel/index.default.ts'),
    import('../src/backend-local/index.ts'),
    import('./messageboard.ts'),
    import('../inspector/board.ts'),
    import('../inspector/store.ts'),
  ])
  const api = fakeMessageboard({ teamId: 'team_acme', accounts: { u_ada: { username: 'ada', name: 'Ada Lovelace' } } })
  const team = which === 'vercel' ? board({ backend: vercel({ team: 'team_acme', api: 'https://api.vercel.com', fetch: as(api, 'user:u_ada'), files: api.files }) }) : board({ backend: local({ memory: true }) })
  page.connect(team)
  return { page, team, api, mirror: (channel: string) => store.mirrorOf(page.getState(), channel) }
}

describe('a channel mirrored in Slack', () => {
  it('is the sync that runs, else the newest one waiting to be accepted, else one that stopped', () => {
    const of = (...syncs: ManagedSyncView[]) => mirrorOf({ syncs }, 'web')?.id
    expect(of(sync('stopped', 'web', 'paused'), sync('waiting', 'web', 'pending'), sync('running', 'web', 'active'))).toBe('running')
    expect(of(sync('stopped', 'web', 'paused'), sync('older', 'web', 'pending'), sync('newer', 'web', 'pending'))).toBe('newer')
    expect(of(sync('stopped', 'web', 'paused'))).toBe('stopped')
    // Another channel's, and a sync with another platform, aren't this channel's mirror.
    expect(of(sync('elsewhere', 'docs', 'active'), sync('issues', 'web', 'active', { source: 'github' } as Partial<ManagedSyncView>))).toBeUndefined()
    expect(mirrorOf({ syncs: null }, 'web')).toBeUndefined()
  })

  it('is asked for from the page, waits on its Slack channel, runs once accepted there, and stops', async () => {
    const { page, team, api, mirror } = await load('vercel')
    await page.loadSyncs()
    expect(page.getState().syncs).toEqual([])
    expect(page.runsSyncs()).toBe(true)

    // A channel nothing was posted in yet is made first: a sync makes none.
    await page.mirror('web', '#acme-web')
    expect((await team.channels()).channels.map((channel) => channel.path)).toContain('web')
    const asked = mirror('web')!
    expect(asked).toMatchObject({ channel: 'web', source: 'slack', state: 'pending', slack: { name: 'acme-web' } })
    expect((await team.syncs()).map((kept) => [kept.id, kept.state])).toEqual([[asked.id, 'pending']])

    // Accepted in Slack: nothing in the feed says so, and the page's next read of the syncs does.
    const kept = api.managedSyncs.get(asked.id)!
    kept.state = 'active'
    delete kept.reason
    await page.loadSyncs()
    expect(mirror('web')).toMatchObject({ id: asked.id, state: 'active' })

    await page.unmirror(asked.id)
    expect(mirror('web')).toBeUndefined()
    expect((await team.syncs()).filter((left) => left.state !== 'paused')).toEqual([])
  })

  it('stays stopped, and stays asked for, when a read of the syncs from before answers after', async () => {
    const { page, team, mirror } = await load('vercel')
    await page.mirror('web', '#acme-web')
    await page.loadSyncs()
    const asked = mirror('web')!
    /** The board's next answer to a read of the syncs, held until `answer` is called: what it says is from when it was asked. */
    const real = team.syncs.bind(team)
    const hold = () => {
      let answer!: () => void
      const held = new Promise<void>((resolve) => (answer = resolve))
      read.mockImplementationOnce(async () => {
        const then = await real()
        await held
        return then
      })
      return answer
    }
    const read = vi.spyOn(team, 'syncs')

    // Read while the mirror waits, answered once it was taken back: the page doesn't bring it back.
    let answer = hold()
    let reading = page.loadSyncs()
    await page.unmirror(asked.id)
    expect(mirror('web')).toBeUndefined()
    answer()
    await reading
    expect(mirror('web')).toBeUndefined()

    // Read while there's none, answered once one was asked for: the page doesn't lose it.
    answer = hold()
    reading = page.loadSyncs()
    await page.mirror('web', '#acme-web')
    expect(mirror('web')).toMatchObject({ state: 'pending' })
    answer()
    await reading
    expect(mirror('web')).toMatchObject({ state: 'pending' })
  })

  it("is asked for from a terminal where the page writes as a project: the board takes no mirror from one, though it says a project may sync", () => {
    expect(asksMirrors({ principal: 'vercel:user:u_ada' })).toBe(true)
    expect(asksMirrors({ principal: 'local:user:ada' })).toBe(true)
    expect(asksMirrors({ principal: 'vercel:project:prj_factory:production' })).toBe(false)
    // The command names the board the page shows by where its discovery says it is, and the Slack channel as it's typed, with or without its mark.
    const acme = { url: 'https://api.vercel.com/v1/messageboard/boards/brd_general?teamId=team_acme' }
    const on = '--url "https://api.vercel.com/v1/messageboard/boards/brd_general?teamId=team_acme"'
    expect(mirrorCommands(acme, 'web', '#acme-web')).toEqual({ commands: [`npx @vercel/board sync web slack/vercel:#acme-web ${on}`] })
    expect(mirrorCommands(acme, 'teams/web', ' acme-web ')).toEqual({ commands: [`npx @vercel/board sync teams/web slack/vercel:#acme-web ${on}`] })
    // A sync makes no channel: one nothing was posted in yet is made first.
    expect(mirrorCommands(acme, 'web', '#acme-web', false)).toEqual({ commands: [`npx @vercel/board channels create web ${on}`, `npx @vercel/board sync web slack/vercel:#acme-web ${on}`] })
    // No Slack channel named yet: no command, with nothing standing where a name goes.
    expect(mirrorCommands(acme, 'web', '')).toEqual({ without: 'slack' })
    expect(mirrorCommands(acme, 'web', ' # ')).toEqual({ without: 'slack' })
  })

  it('has no command to copy until it names this board: one with no board in it would ask whichever board the terminal is on', async () => {
    // The board didn't say where it is, or says somewhere a command doesn't find a team's board by.
    expect(mirrorCommands(null, 'web', '#acme-web')).toEqual({ without: 'board' })
    for (const url of ['http://localhost:4747', 'https://board.acme.dev/api/board', 'https://api.vercel.com/v1/messageboard/boards/brd_general', 'https://api.vercel.com.acme.dev/v1/messageboard/boards/brd_general?teamId=team_acme'])
      expect(mirrorCommands({ url }, 'web', '#acme-web'), url).toEqual({ without: 'board' })

    // The page's first ask of the board failed: it's asked again, one ask at a time, until it answers, and no more after.
    const { page, team } = await load('vercel')
    const ask = vi.spyOn(team, 'discovery')
    ask.mockRejectedValueOnce(new Error('the board didn\'t answer'))
    await Promise.all([page.loadDiscovery(), page.loadDiscovery()])
    expect(ask).toHaveBeenCalledTimes(1)
    expect(page.getState().discovery).toBeNull()
    expect(mirrorCommands(page.getState().discovery, 'web', '#acme-web')).toEqual({ without: 'board' })
    await page.loadDiscovery()
    const found = page.getState().discovery
    expect(found?.url).toMatch(/^https:\/\/api\.vercel\.com\/v1\/messageboard\/boards\/[\w-]+\?teamId=team_acme$/)
    expect(mirrorCommands(found, 'web', '#acme-web')).toEqual({ commands: [`npx @vercel/board sync web slack/vercel:#acme-web --url "${found!.url}"`] })
    await page.loadDiscovery()
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it("never puts what a shell reads as more than a word into a command: the channel is whatever the page's address names", () => {
    const acme = { url: 'https://api.vercel.com/v1/messageboard/boards/brd_general?teamId=team_acme' }
    // What's offered holds only letters every shell reads as they are, with the board's address alone in quotes.
    const plain = /^npx @vercel\/board (?:sync|channels create) [a-z0-9_\/-]+(?: slack\/vercel:#[a-z0-9_-]+)? --url "https:\/\/api\.vercel\.com\/v1\/messageboard\/boards\/[A-Za-z0-9_-]+\?teamId=[A-Za-z0-9_-]+"$/
    const marks = [' ', '&', '|', ';', '<', '>', '^', '%', '$', '`', '"', "'", '\\', '(', ')', '!', '*', '?', '\n', '\r', '\t', '\u0000', '\u00a0', '\uff06', '\u02ba']
    for (const mark of marks) {
      const shown = JSON.stringify(mark)
      // In the channel, at its start, inside it and at its end.
      for (const channel of [`${mark}web`, `web${mark}calc`, `web${mark}`]) expect(mirrorCommands(acme, channel, '#acme-web'), `channel ${shown}`).toEqual({ without: 'channel' })
      // In the Slack channel's name: inside it there's no command, and around it only a space, which is left out.
      expect(mirrorCommands(acme, 'web', `acme${mark}calc`), `slack ${shown}`).toEqual({ without: 'name' })
      for (const slack of [`${mark}acme`, `acme${mark}`, `#${mark}acme`]) {
        const asked = mirrorCommands(acme, 'web', slack)
        if ('commands' in asked) expect(asked.commands, `slack ${shown}`).toEqual([`npx @vercel/board sync web slack/vercel:#acme --url "${acme.url}"`])
        expect('commands' in asked, `slack ${shown}`).toBe(mark.trim() === '' && slack !== `#${mark}acme`)
      }
      // In where the board says it is.
      for (const url of [`${acme.url}${mark}calc`, `${mark}${acme.url}`, `https://api.vercel.com/v1/messageboard/boards/brd${mark}calc?teamId=team_acme`]) expect(mirrorCommands({ url }, 'web', '#acme-web'), `board ${shown}`).toEqual({ without: 'board' })
    }
    expect(mirrorCommands(acme, 'web&calc', '#acme-web')).toEqual({ without: 'channel' })
    expect(mirrorCommands(acme, 'web', '#acme-web&calc')).toEqual({ without: 'name' })
    expect(mirrorCommands(acme, 'web', '#Acme Web')).toEqual({ without: 'name' })
    expect(mirrorCommands(acme, 'web', 'a'.repeat(81))).toEqual({ without: 'name' })

    // A channel is one the board would take, as its contract says a path: nothing else, and nothing longer.
    for (const path of ['web', 'teams/web', 'a', '0', 'errors-www', 'www/production', 'a_b/c-d/e0', 'a'.repeat(CHANNEL_PATH_MAX), '', '/', '/web', 'web/', 'teams//web', '-web', '_web', 'Web', 'teams/-web', 'web.dev', 'web\n', 'wéb', 'a'.repeat(CHANNEL_PATH_MAX + 1)])
      expect('commands' in mirrorCommands(acme, path, '#acme-web'), JSON.stringify(path.slice(0, 20))).toBe(ChannelPath.safeParse(path).success)

    // With a channel made first too.
    for (const there of [true, false]) {
      const asked = mirrorCommands(acme, 'teams/web_2', '#acme-web_2', there)
      expect('commands' in asked && asked.commands.length).toBe(there ? 1 : 2)
      for (const command of 'commands' in asked ? asked.commands : []) expect(command).toMatch(plain)
    }
  })

  it('is never offered on a board that runs no syncs itself, which is asked once', async () => {
    const { page, team, mirror } = await load('local')
    const read = vi.spyOn(team, 'syncs')
    await page.loadSyncs()
    await page.loadSyncs()
    expect(read).toHaveBeenCalledTimes(1)
    expect(page.runsSyncs()).toBe(false)
    expect(page.getState().syncs).toBeNull()
    expect(mirror('web')).toBeUndefined()
  })
})
