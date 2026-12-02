import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReceivedEvent } from '../src/sync/provider.ts'
import type { LinearOptions } from '../src/sync/linear.ts'
import { memory } from '../src/store/memory.ts'
import { block } from '../src/contract/blocks.ts'
import { BOARD_URL, caller, personToken, testBoard } from './harness.ts'

vi.mock('@vercel/connect/chat', () => {
  throw new Error('@vercel/connect is not installed')
})
const { linear, teams } = await import('../src/sync/linear.ts')

const secret = 'whsec-linear'
const apiKey = 'lin_api_static'
const OWNER = '90d05ba0-0000-4000-8000-000000000001'
const ISSUE = '6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
const OPENED = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const owner = { id: OWNER, name: 'Patt', url: 'https://linear.app/acme/profiles/patt', avatarUrl: 'https://avatars.test/patt.png', type: 'user' }
const ada = { id: 'user-ada', name: 'Ada Lovelace', url: 'https://linear.app/acme/profiles/ada', type: 'user' }
const issue = { id: ISSUE, identifier: 'ENG-12', title: 'Sync Linear to the board', url: 'https://linear.app/acme/issue/ENG-12/sync-linear-to-the-board' }
const thread = `linear:ENG:${ISSUE}`
const state = { name: 'Todo', type: 'unstarted' }

type Call = { query: string; variables: Record<string, unknown>; authorization: string | null; url: string }
const calls: Call[] = []
const comments = new Map<string, { id: string; body: string }>()
let hold: Promise<void> | null = null

beforeEach(() => {
  calls.length = 0
  comments.clear()
  hold = null
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    const { query, variables } = (await request.json()) as { query: string; variables: Record<string, unknown> }
    calls.push({ query, variables, authorization: request.headers.get('authorization'), url: request.url })
    const answer = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } })
    const stored = (id: string) => ({ ...comments.get(id), createdAt: '2026-11-20T10:00:00.000Z', updatedAt: '2026-11-20T10:00:00.000Z', url: `${issue.url}#comment-${id}`, issue: { id: ISSUE }, user: { id: OWNER }, reactions: [] })
    if (query.includes('LinearAdapterViewerOrganization')) return answer({ viewer: { id: OWNER, displayName: 'patt', organization: { id: 'org-1' } } })
    if (/query teams/i.test(query)) return answer({ teams: { nodes: [{ id: 'team-eng', key: 'ENG', name: 'Engineering' }], pageInfo: { hasNextPage: false } } })
    if (/^\s*query issue\(/i.test(query)) return answer({ issue: { ...issue, description: null, priority: 0, priorityLabel: 'No priority', team: { id: 'team-eng' }, state: { id: 'state-todo' }, reactions: [], sharedAccess: { isShared: false, sharedWithCount: 0, viewerHasOnlySharedAccess: false, sharedWithUsers: [], disallowedIssueFields: [] } } })
    if (/^\s*query workflowState\(/i.test(query)) return answer({ workflowState: { id: 'state-todo', name: 'Todo', type: 'unstarted', color: '#ccc', position: 1, team: { id: 'team-eng' } } })
    if (/^\s*query issue_labels\(/i.test(query)) return answer({ issue: { labels: { nodes: [], pageInfo: { hasNextPage: false } } } })
    if (/issueCreate\(/.test(query)) {
      if (hold) await hold
      return answer({ issueCreate: { success: true, lastSyncId: 1, issue: { id: OPENED } } })
    }
    if (/commentCreate\(/.test(query)) {
      const id = `c0000000-0000-4000-8000-${String(comments.size + 1).padStart(12, '0')}`
      comments.set(id, { id, body: String((variables.input as { body: string }).body) })
      if (hold) await hold
      return answer({ commentCreate: { success: true, lastSyncId: 2, comment: { id } } })
    }
    if (/commentUpdate\(/.test(query)) {
      const id = String(variables.id)
      comments.set(id, { id, body: String((variables.input as { body: string }).body) })
      return answer({ commentUpdate: { success: true, lastSyncId: 3, comment: { id } } })
    }
    if (/^\s*query comment\(/i.test(query)) return answer({ comment: stored(String(variables.id)) })
    if (/query BoardIssueAttached/.test(query)) return answer({ issues: { nodes: [] } })
    throw new Error(`unexpected Linear call: ${query.slice(0, 80)}`)
  })
})
afterEach(() => vi.unstubAllGlobals())

const signed = (payload: Record<string, unknown>, url: string, signWith = secret) => {
  const body = JSON.stringify({ organizationId: 'org-1', webhookId: 'hook-1', webhookTimestamp: Date.now(), ...payload })
  return new Request(url, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'linear-delivery': `delivery-${Math.random()}`, 'linear-signature': createHmac('sha256', signWith).update(body).digest('hex') },
  })
}

function setup() {
  const provider = linear({ apiKey, webhookSecret: secret }, teams({ ENG: 'dev' }))
  const send = async (payload: Record<string, unknown>, signWith = secret) => {
    const received: ReceivedEvent[] = []
    const response = await provider.receive('linear', signed(payload, 'https://board.test/webhooks/linear', signWith), async (event) => void received.push(event))
    return { status: response.status, events: received.map((r) => r.event) }
  }
  return { provider, send }
}

const comment = (id: string, body: string, user: typeof owner | typeof ada = owner, extra: Record<string, unknown> = {}) => ({
  id, body, issueId: ISSUE, createdAt: '2026-11-20T10:00:00Z', updatedAt: '2026-11-20T10:00:00Z', user, issue: { id: ISSUE, title: issue.title }, ...extra,
})
const commented = (action: string, id: string, body: string, user: typeof owner | typeof ada = owner, extra: Record<string, unknown> = {}) =>
  ({ type: 'Comment', action, url: `${issue.url}#comment-${id}`, data: comment(id, body, user, extra) })
const issued = (action: string, data: Record<string, unknown>, actor: typeof owner | typeof ada = owner, extra: Record<string, unknown> = {}) =>
  ({ type: 'Issue', action, url: issue.url, data: { ...issue, team: { key: 'ENG' }, state, ...data }, actor, ...extra })

it("takes a webhook signed with the webhook's signing secret, and refuses one signed with another or not at all", async () => {
  const { provider, send } = setup()
  const taken = await send(commented('create', 'comment-1', 'Looks **good**', ada))
  expect(taken.status).toBe(200)
  expect(taken.events).toMatchObject([{ kind: 'message', channel: 'linear:ENG', thread, subthread: `${thread}:c:comment-1`, message: 'comment-1', text: 'Looks **good**' }])

  const forged = await send(commented('create', 'comment-2', 'forged', ada), 'another-secret')
  expect(forged.status).toBeGreaterThanOrEqual(400)
  expect(forged.events).toEqual([])

  const unsigned = new Request('https://board.test/webhooks/linear', { method: 'POST', body: JSON.stringify({ ...commented('create', 'comment-3', 'unsigned', ada), organizationId: 'org-1', webhookTimestamp: Date.now() }) })
  const received: ReceivedEvent[] = []
  expect((await provider.receive('linear', unsigned, async (event) => void received.push(event))).status).toBeGreaterThanOrEqual(400)
  expect(received).toEqual([])
})

it('refuses to be made without an API key or a signing secret', () => {
  expect(() => linear({ apiKey: '', webhookSecret: secret }, teams({}))).toThrow('linear needs an API key')
  expect(() => linear({ apiKey, webhookSecret: '' }, teams({}))).toThrow("linear needs its webhook's signing secret")
  // @ts-expect-error an API key and an adapter are two ways to say who the board is on Linear
  const both: LinearOptions = { apiKey, webhookSecret: secret, adapter: 'linear/acme' }
  // @ts-expect-error an API key comes with the secret its webhooks are signed with
  const unsigned: LinearOptions = { apiKey }
  void [both, unsigned]
})

it("calls Linear with the API key, at Linear's API or the one it's given", async () => {
  const { provider } = setup()
  await expect(provider.resolveChannel('eng')).resolves.toBe('ENG')
  expect(calls.at(-1)).toMatchObject({ authorization: apiKey, url: 'https://api.linear.app/graphql' })

  const elsewhere = linear({ apiKey, webhookSecret: secret, apiUrl: 'https://linear.acme.test/graphql' }, teams({ ENG: 'dev' }))
  await elsewhere.resolveChannel('eng')
  expect(calls.at(-1)?.url).toBe('https://linear.acme.test/graphql')
})

it("brings in what the key's user writes on Linear: comments, replies, and their edits and deletes", async () => {
  const { send } = setup()
  const written = await send(commented('create', 'comment-1', 'I wrote this on Linear'))
  expect(written.events).toMatchObject([{
    kind: 'message', channel: 'linear:ENG', thread, subthread: `${thread}:c:comment-1`, message: 'comment-1', text: 'I wrote this on Linear',
    author: { id: `linear:user:${OWNER}`, handle: 'patt', name: 'Patt', avatar: 'https://avatars.test/patt.png', isBot: false },
  }])

  const replied = await send(commented('create', 'comment-2', 'and this reply', owner, { parentId: 'comment-1' }))
  expect(replied.events).toMatchObject([{ kind: 'message', thread, subthread: `${thread}:c:comment-1`, message: 'comment-2' }])

  const edited = await send(commented('update', 'comment-1', 'I rewrote this on Linear', owner, { updatedAt: '2026-11-20T10:05:00Z' }))
  expect(edited.events).toMatchObject([{ kind: 'edited', thread, message: 'comment-1', text: 'I rewrote this on Linear' }])

  const deleted = await send(commented('remove', 'comment-1', 'I rewrote this on Linear'))
  expect(deleted.events).toMatchObject([{ kind: 'deleted', thread, message: 'comment-1' }])
})

it("opens a thread for an issue the key's user files or edits on Linear, as for anyone's", async () => {
  const { send } = setup()
  const filed = await send(issued('create', { creatorId: OWNER }))
  expect(filed.events).toMatchObject([{ kind: 'lifecycle', type: 'issue.created', channel: 'linear:ENG', thread, createRoot: true, labels: { issue: 'ENG-12', state: 'unstarted' }, author: { id: `linear:user:${OWNER}`, handle: 'patt', isBot: false } }])

  const touched = await send(issued('update', { creatorId: OWNER, state: { name: 'In Progress', type: 'started' } }, owner, { updatedFrom: { stateId: 'state-todo' } }))
  expect(touched.events).toMatchObject([{ kind: 'lifecycle', type: 'issue.updated', createRoot: true, labels: { state: 'started' } }])
})

it("never opens a second root for an issue the board opened, though it's filed by the key's user, even when its webhook comes before Linear answers", async () => {
  const { provider, send } = setup()
  let answer!: () => void
  hold = new Promise<void>((resolve) => { answer = resolve })
  const opening = provider.post('ENG', 'channel', { markdown: '**julian**: Flaky checkout test' })
  await vi.waitFor(() => expect(calls.some((call) => /issueCreate\(/.test(call.query))).toBe(true))
  const echoing = send(issued('create', { id: OPENED, creatorId: OWNER }))
  answer()
  expect(await opening).toEqual({ thread: `ENG:${OPENED}`, message: 'issue' })
  expect((await echoing).events).toMatchObject([{ type: 'issue.created', thread: `linear:ENG:${OPENED}`, createRoot: false }])

  const edited = await send(issued('update', { id: OPENED, creatorId: OWNER }, ada, { updatedFrom: { priority: 2 } }))
  expect(edited.events).toMatchObject([{ type: 'issue.updated', thread: `linear:ENG:${OPENED}`, createRoot: false }])
})

it("leaves out the comment the board posted, though it's by the key's user, even when its webhook comes before Linear answers the post", async () => {
  const { provider, send } = setup()
  let answer!: () => void
  hold = new Promise<void>((resolve) => { answer = resolve })
  const posting = provider.post(`ENG:${ISSUE}`, 'thread', { markdown: '**julian**: on it' })
  await vi.waitFor(() => expect(comments.size).toBe(1))
  const [id] = [...comments.keys()]
  const echoing = send(commented('create', id!, '**julian**: on it'))
  answer()
  expect(await posting).toEqual({ thread: `ENG:${ISSUE}`, message: id })
  expect((await echoing).events).toEqual([])

  const theirs = await send(commented('create', 'comment-9', 'and I wrote this one myself'))
  expect(theirs.events).toMatchObject([{ kind: 'message', message: 'comment-9' }])
})

it("keeps an issue in step both ways as the key's user: their issue and comment land once, a board reply goes out once, and neither it nor its edit comes back", async () => {
  const store = memory()
  const mounted = () => testBoard({ store, sync: { linear: linear({ apiKey, webhookSecret: secret }, teams({ ENG: 'dev' })) } })
  const board = mounted()
  const julian = caller(board.fetch, await personToken())
  const webhook = async (on: { fetch(request: Request): Promise<Response> }, payload: Record<string, unknown>) => expect((await on.fetch(signed(payload, `${BOARD_URL}/webhooks/linear`))).status).toBe(200)
  const roots = async () => ((await julian('GET', '/messages?channel=dev')).body.messages as { id: string; text: string; re: string | null }[]).filter((message) => message.re === null)
  const texts = async () => {
    const [root] = await roots()
    if (!root) return []
    const { message, replies } = (await julian('GET', `/messages/${root.id}`)).body as { message: { text: string }; replies: { text: string; deleted?: boolean }[] }
    return [message.text, ...replies.filter((reply) => !reply.deleted).map((reply) => reply.text)]
  }
  const title = `ENG-12: ${issue.title}\n${issue.url}\n\n${block('linear-issue@1', { identifier: 'ENG-12', title: issue.title, url: issue.url })}`

  await webhook(board, issued('create', { creatorId: OWNER }))
  await vi.waitFor(async () => expect(await texts()).toEqual([title]))
  const root = (await roots())[0]!

  await webhook(board, commented('create', 'comment-1', 'I wrote this on Linear'))
  await vi.waitFor(async () => expect(await texts()).toContain('I wrote this on Linear'))

  const reply = (await julian('POST', '/messages', { re: root.id, text: 'on it' })).body.message as { id: string }
  await vi.waitFor(() => expect(comments.size).toBe(1))
  const [posted] = [...comments.values()]
  expect(posted!.body).toContain('on it')
  await webhook(board, commented('create', posted!.id, posted!.body))

  await julian('POST', `/messages/${reply.id}/edit`, { text: 'on it, fix is up' })
  await vi.waitFor(() => expect(comments.get(posted!.id)!.body).toContain('fix is up'))
  const patched = comments.get(posted!.id)!.body
  await webhook(board, commented('update', posted!.id, patched, owner, { updatedAt: '2026-11-20T10:05:00Z' }))

  const restarted = mounted()
  await webhook(restarted, commented('create', posted!.id, patched))
  await webhook(restarted, commented('update', posted!.id, `${patched} (edited on Linear)`, owner, { updatedAt: '2026-11-20T10:09:00Z' }))
  await webhook(restarted, commented('create', 'comment-2', 'thanks'))

  await vi.waitFor(async () => expect(await texts()).toContain('thanks'))
  expect(await texts()).toEqual([title, 'I wrote this on Linear', 'on it, fix is up', 'thanks'])
  expect(calls.filter((call) => /commentCreate\(/.test(call.query))).toHaveLength(1)
  expect(await roots()).toHaveLength(1)
})

it("opens one issue for a board root, and its webhook, by the key's user, opens no second root", async () => {
  const store = memory()
  const mounted = () => testBoard({ store, sync: { linear: linear({ apiKey, webhookSecret: secret }, teams({ ENG: 'dev' })) } })
  const board = mounted()
  const julian = caller(board.fetch, await personToken())
  const webhook = async (on: { fetch(request: Request): Promise<Response> }, payload: Record<string, unknown>) => expect((await on.fetch(signed(payload, `${BOARD_URL}/webhooks/linear`))).status).toBe(200)
  const roots = async () => ((await julian('GET', '/messages?channel=dev')).body.messages as { id: string; text: string; re: string | null; labels: Record<string, string> }[]).filter((message) => message.re === null)

  await julian('POST', '/messages', { channel: 'dev', text: 'Flaky checkout test' })
  await vi.waitFor(() => expect(calls.filter((call) => /issueCreate\(/.test(call.query))).toHaveLength(1))
  const opened = { id: OPENED, identifier: 'ENG-13', title: 'Flaky checkout test', creatorId: OWNER }
  await webhook(board, issued('create', opened))
  await vi.waitFor(async () => expect((await roots())[0]?.labels).toMatchObject({ issue: 'ENG-13', state: 'unstarted' }))

  const restarted = mounted()
  await webhook(restarted, issued('update', { ...opened, state: { name: 'In Progress', type: 'started' } }, owner, { updatedFrom: { stateId: 'state-todo' } }))
  await vi.waitFor(async () => expect((await roots())[0]?.labels).toMatchObject({ issue: 'ENG-13', state: 'started' }))
  expect((await roots()).map((root) => root.text)).toEqual(['Flaky checkout test'])
  expect(calls.filter((call) => /issueCreate\(/.test(call.query))).toHaveLength(1)
})
