import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { connector, linearEvents } from '../src/sync/connect.ts'
import { into } from '../src/sync/fn.ts'
import { BOARD_URL, caller, personToken, PROJECT_ID, testBoard, testKeys, triggerToken, VERCEL_ISS } from './harness.ts'

// Vercel's issuer, as the network serves it: its discovery document and its keys. Nothing else is reachable,
// Linear least of all: a read of it would fail the test.
const DISCOVERY = `${VERCEL_ISS}/.well-known/openid-configuration`
const KEYS = `${VERCEL_ISS}/.well-known/jwks`
beforeAll(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === DISCOVERY) return Response.json({ issuer: VERCEL_ISS, jwks_uri: KEYS })
    if (url === KEYS) return Response.json(testKeys)
    throw new Error(`nothing reads ${url}`)
  })
  // The deployment the board runs in: Connect forwards to one project and environment.
  vi.stubEnv('VERCEL_PROJECT_ID', PROJECT_ID)
  vi.stubEnv('VERCEL_ENV', 'production')
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

type Message = { id: string; text: string; re: string | null; labels: Record<string, string>; author: { name: string; handle: string } | null; deleted: boolean }

async function setup() {
  const board = testBoard({ sync: { linear: connector('linear/acme', into('issues'), { read: linearEvents }) } })
  const call = caller(board.fetch, await personToken())
  let sent = 0
  /** A Linear webhook as Connect forwards it: Linear's body, Connect's token, and Linear's own delivery ID and event name as what Connect names it with. */
  const forward = async (payload: Record<string, unknown> | string, id = `delivery-${++sent}`) =>
    board.fetch(new Request(`${BOARD_URL}/webhooks/linear`, {
      method: 'POST',
      body: typeof payload === 'string' ? payload : JSON.stringify({ organizationId: 'org-1', webhookId: 'hook-1', ...payload }),
      headers: {
        'content-type': 'application/json', 'x-trigger-event-id': id, 'x-trigger-event-type': typeof payload === 'string' ? 'Issue' : String(payload.type),
        authorization: `Bearer ${await triggerToken('linear/acme')}`,
      },
    }))
  const read = async () => (await call('GET', '/messages?channel=issues')).body.messages as Message[]
  /** The channel once it holds `count` messages, oldest first. */
  const landed = async (count: number) => {
    await vi.waitFor(async () => expect(await read()).toHaveLength(count))
    return read()
  }
  return { forward, read, landed }
}

const ISSUE = '0f8fad5b-d9cb-469f-a165-70867728950e'
const URL12 = 'https://linear.app/acme/issue/ENG-12/sync-linear-to-the-board'
const ada = { id: 'user-ada', name: 'Ada Lovelace', url: 'https://linear.app/acme/profiles/ada', avatarUrl: 'https://avatars.example/ada', type: 'user' }
const grace = { id: 'user-grace', name: 'Grace Hopper', url: 'https://linear.app/acme/profiles/grace', avatarUrl: 'https://avatars.example/grace', type: 'user' }
const triage = { id: 'app-triage', name: 'Triage', type: 'OauthClient' }

/** ENG-12 as an `Issue` webhook carries it. */
const issue = (more: Record<string, unknown> = {}) => ({
  id: ISSUE, identifier: 'ENG-12', title: 'Sync Linear to the board', url: URL12, description: 'Each issue is a thread.',
  team: { id: 'team-eng', key: 'ENG', name: 'Engineering' }, state: { id: 'state-1', name: 'Todo', type: 'unstarted' },
  creatorId: ada.id, priority: 2, priorityLabel: 'High', project: { id: 'project-1', name: 'Board sync' }, projectId: 'project-1',
  labels: [{ id: 'label-1', name: 'Bug' }], assignee: grace, assigneeId: grace.id, ...more,
})
const created = { type: 'Issue', action: 'create', url: URL12, actor: ada, data: issue() }
const updated = (data: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  ({ type: 'Issue', action: 'update', url: URL12, actor: grace, data: issue(data), updatedFrom: {}, ...more })
/** A comment on ENG-12, which carries the issue it is on: its ID, its title, and its link. */
const commented = (id: string, body: string, more: Record<string, unknown> = {}) => ({
  type: 'Comment', action: 'create', url: `${URL12}#comment-${id}`, actor: grace,
  data: { id, body, issueId: ISSUE, userId: grace.id, user: grace, issue: { id: ISSUE, identifier: 'ENG-12', title: 'Sync Linear to the board', url: URL12, team: { id: 'team-eng', key: 'ENG', name: 'Engineering' } } },
  ...more,
})

it('opens a thread for a new issue: its ID, title, link, and description, by whoever opened it, labeled with what it is', async () => {
  const { forward, landed } = await setup()
  expect((await forward(created)).status).toBe(200)
  const [root] = await landed(1)
  expect(root!.text).toBe(`ENG-12: Sync Linear to the board\n${URL12}\n\nEach issue is a thread.`)
  expect([root!.re, root!.author?.name, root!.author?.handle]).toEqual([null, 'Ada Lovelace', 'ada'])
  expect(root!.labels).toMatchObject({ issue: 'ENG-12', state: 'unstarted', priority: 'high', project: 'board-sync', 'tag.bug': 'Bug', 'assignee.grace': 'grace' })
})

it("lands a comment as a reply in its issue's thread, by whoever wrote it", async () => {
  const { forward, landed } = await setup()
  await forward(created)
  await forward(commented('c1', 'Looks **good**'))
  const [root, reply] = await landed(2)
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['Looks **good**', root!.id, 'Grace Hopper'])
})

it("opens the thread from a comment's own webhook for an issue the board hasn't seen, and fills it in at the issue's next change", async () => {
  const { forward, landed, read } = await setup()
  await forward(commented('c1', 'Is this still planned?'))
  const [root, reply] = await landed(2)
  // What the comment says of its issue, and nothing asked of Linear: no description, no state.
  expect(root!.text).toBe(`ENG-12: Sync Linear to the board\n${URL12}`)
  expect(root!.re).toBeNull()
  expect(root!.labels).toMatchObject({ issue: 'ENG-12' })
  expect(root!.labels).not.toHaveProperty('state')
  expect([reply!.text, reply!.re]).toEqual(['Is this still planned?', root!.id])
  // The next comment joins the thread the first one made.
  await forward(commented('c2', 'Yes, this cycle.', { actor: ada, data: { ...commented('c2', 'Yes, this cycle.').data, user: ada, userId: ada.id } }))
  const [, , second] = await landed(3)
  expect([second!.text, second!.re, second!.author?.name]).toEqual(['Yes, this cycle.', root!.id, 'Ada Lovelace'])
  // The issue's own next event says the rest.
  await forward(updated({ state: { id: 'state-2', name: 'In Progress', type: 'started' } }, { updatedFrom: { stateId: 'state-1' } }))
  await vi.waitFor(async () => expect((await read())[0]!.labels).toMatchObject({ state: 'started', priority: 'high', 'assignee.grace': 'grace' }))
  expect((await read())[0]!.text).toBe(`ENG-12: Sync Linear to the board\n${URL12}\n\nEach issue is a thread.`)
  expect(await read()).toHaveLength(3)
})

it("moves an issue's labels with its state and its properties, and says nothing", async () => {
  const { forward, landed, read } = await setup()
  await forward(created)
  await landed(1)
  await forward(updated(
    { state: { id: 'state-3', name: 'Done', type: 'completed' }, priority: 0, priorityLabel: 'No priority', labels: [], assignee: undefined, assigneeId: undefined, project: undefined, projectId: undefined },
    { updatedFrom: { stateId: 'state-1' } },
  ))
  await vi.waitFor(async () => expect((await read())[0]!.labels).toMatchObject({ issue: 'ENG-12', state: 'completed' }))
  const [root, ...replies] = await read()
  for (const gone of ['priority', 'project', 'tag.bug', 'assignee.grace']) expect(root!.labels).not.toHaveProperty(gone)
  expect(replies).toEqual([])
})

it('says a new title and a new description on the root', async () => {
  const { forward, landed, read } = await setup()
  await forward(created)
  await landed(1)
  await forward(updated({ title: 'Sync Linear both ways', description: 'Comments too.' }, { updatedFrom: { title: 'Sync Linear to the board', description: 'Each issue is a thread.' } }))
  await vi.waitFor(async () => expect((await read())[0]!.text).toBe(`ENG-12: Sync Linear both ways\n${URL12}\n\nComments too.`))
})

it('keeps an issue in its thread when it moves to another team, and says its new ID', async () => {
  const { forward, landed, read } = await setup()
  await forward(created)
  await forward(commented('c1', 'Moving this to ops.'))
  const [root] = await landed(2)
  const moved = 'https://linear.app/acme/issue/OPS-3/sync-linear-to-the-board'
  await forward(updated({ identifier: 'OPS-3', url: moved, team: { id: 'team-ops', key: 'OPS', name: 'Operations' } }, { url: moved, updatedFrom: { teamId: 'team-eng', number: 12 } }))
  await vi.waitFor(async () => expect((await read())[0]!.labels).toMatchObject({ issue: 'OPS-3' }))
  expect((await read())[0]!.text).toBe(`OPS-3: Sync Linear to the board\n${moved}\n\nEach issue is a thread.`)
  // A comment after the move is in the same thread.
  await forward({ ...commented('c2', 'Got it.'), url: `${moved}#comment-c2` })
  const [, , after] = await landed(3)
  expect(after!.re).toBe(root!.id)
})

it("follows a comment's edit, and its delete", async () => {
  const { forward, landed, read } = await setup()
  await forward(created)
  await forward(commented('c1', 'Looks good'))
  const [, reply] = await landed(2)
  await forward({ ...commented('c1', 'Looks good to me'), action: 'update' })
  await vi.waitFor(async () => expect((await read())[1]!.text).toBe('Looks good to me'))
  expect((await read())[1]!.deleted).toBe(false)
  await forward({ ...commented('c1', 'Looks good to me'), action: 'remove' })
  await vi.waitFor(async () => expect((await read()).find(({ id }) => id === reply!.id)?.deleted).toBe(true))
})

it("opens an old issue's thread when a person edits it, and not for an automation's edit or an archive", async () => {
  const { forward, landed, read } = await setup()
  // An app's sweep through old issues, and an archive, bring none of them in.
  expect((await forward(updated({ priority: 1, priorityLabel: 'Urgent' }, { actor: triage }))).status).toBe(200)
  expect((await forward(updated({ archivedAt: '2026-01-05T10:00:00Z' }, { actor: ada }))).status).toBe(200)
  // A person's edit does. The root is by whoever made it, so neither event before it opened one.
  await forward(updated({ priority: 1, priorityLabel: 'Urgent' }))
  const [root] = await landed(1)
  expect(root!.text).toBe(`ENG-12: Sync Linear to the board\n${URL12}\n\nEach issue is a thread.`)
  expect([root!.author?.name, root!.labels.priority]).toEqual(['Grace Hopper', 'urgent'])
  expect(await read()).toHaveLength(1)
})

it('takes an event about no issue, and one whose body it cannot read, and lands nothing', async () => {
  const { forward, landed, read } = await setup()
  // A project's own event, a comment on a project update, a comment that says nothing, an issue's removal, and bodies that are no webhook.
  expect((await forward({ type: 'Project', action: 'create', actor: ada, data: { id: 'project-1', name: 'Board sync' } })).status).toBe(200)
  expect((await forward({ type: 'Comment', action: 'create', actor: ada, data: { id: 'c9', body: 'On track.', projectUpdateId: 'update-1', user: ada } })).status).toBe(200)
  expect((await forward(commented('c0', '   '))).status).toBe(200)
  expect((await forward({ type: 'Issue', action: 'remove', actor: ada, data: issue() })).status).toBe(200)
  expect((await forward({ type: 'Issue', action: 'create', actor: ada })).status).toBe(200)
  expect((await forward('not json')).status).toBe(200)
  expect((await forward('[1, 2]')).status).toBe(200)
  // Another issue, after them all, is the only thing in the channel.
  const other = 'https://linear.app/acme/issue/ENG-13/read-a-project'
  await forward({ ...created, url: other, data: issue({ id: '7c9e6679-7425-40de-944b-e07fc1f90ae7', identifier: 'ENG-13', title: 'Read a project', url: other, description: null }) })
  await landed(1)
  expect((await read()).map(({ text }) => text)).toEqual([`ENG-13: Read a project\n${other}`])
})
