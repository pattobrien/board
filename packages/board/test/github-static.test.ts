import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mirror } from '../src/sync/fn.ts'
import type { ReceivedEvent } from '../src/sync/provider.ts'
import type { GitHubOptions } from '../src/sync/github.ts'
import { memory } from '../src/store/memory.ts'
import { block } from '../src/contract/blocks.ts'
import { BOARD_URL, caller, personToken, testBoard } from './harness.ts'

vi.mock('@vercel/connect/chat', () => {
  throw new Error('@vercel/connect is not installed')
})
const { github, repos } = await import('../src/sync/github.ts')

const secret = 'whsec-github'
const token = 'ghp_static'
type User = { id: number; login: string; type: string; avatar_url?: string }
const owner: User = { id: 501, login: 'patt', type: 'User', avatar_url: 'https://avatars.test/patt.png' }
const ada: User = { id: 42, login: 'ada', type: 'User' }
const repository = { id: 1, name: 'www', full_name: 'acme/www', owner: { id: 2, login: 'acme' } }
const pull = { number: 100, title: 'Read line numbers out', html_url: 'https://github.com/acme/www/pull/100', draft: false, merged: false, state: 'open', user: ada, labels: [], assignees: [], head: { sha: 'a1b2c3d4' } }
const issue = { number: 100, title: pull.title, pull_request: { url: 'x' } }
const pullRoot = `PR #100: ${pull.title}\n${pull.html_url}\n\n${block('github-pr@1', { repository: 'acme/www', number: 100, title: pull.title, url: pull.html_url })}`

type Call = { method: string; path: string; authorization: string | null; body: Record<string, unknown> | null }
const calls: Call[] = []
let nextComment = 9000
let hold: Promise<void> | null = null

const comment = (id: number, body: string, user = owner, updated = '2026-11-20T10:00:00Z') => ({
  id, body, user, created_at: '2026-11-20T10:00:00Z', updated_at: updated, html_url: `${pull.html_url}#issuecomment-${id}`,
})

beforeEach(() => {
  calls.length = 0
  nextComment = 9000
  hold = null
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    const pathname = new URL(request.url).pathname.replace(/^\/api\/v3/, '')
    const text = await request.text()
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null
    const answer = (data: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
    if (request.method === 'POST' && pathname === '/graphql') return answer({ data: { repository: { pullRequest: null } } })
    calls.push({ method: request.method, path: new URL(request.url).pathname, authorization: request.headers.get('authorization'), body })
    if (request.method === 'GET' && pathname === '/user') return answer(owner)
    if (request.method === 'GET' && pathname === '/repos/acme/www/pulls/100') return answer(pull)
    if (request.method === 'POST' && pathname === '/repos/acme/www/issues/100/comments') {
      const created = comment(++nextComment, String(body?.body))
      if (hold) await hold
      return answer(created, 201)
    }
    if (request.method === 'PATCH' && /^\/repos\/acme\/www\/issues\/comments\/\d+$/.test(pathname)) return answer(comment(Number(pathname.split('/').pop()), String(body?.body)))
    if (request.method === 'DELETE' && /^\/repos\/acme\/www\/issues\/comments\/\d+$/.test(pathname)) return answer(null, 204)
    throw new Error(`unexpected GitHub call: ${request.method} ${pathname}`)
  })
})
afterEach(() => vi.unstubAllGlobals())

const signed = (event: string, payload: unknown, url: string, signWith = secret) => {
  const body = JSON.stringify(payload)
  return new Request(url, {
    method: 'POST', body,
    headers: {
      'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': `${event}:${Math.random()}`,
      'x-hub-signature-256': `sha256=${createHmac('sha256', signWith).update(body).digest('hex')}`,
    },
  })
}

function setup() {
  const provider = github({ token, webhookSecret: secret }, repos({ 'acme/www': 'dev' }))
  const send = async (event: string, payload: unknown, signWith = secret) => {
    const received: ReceivedEvent[] = []
    const response = await provider.receive('github', signed(event, payload, 'https://board.test/webhooks/github', signWith), async (e) => void received.push(e))
    return { status: response.status, events: received.map((r) => r.event) }
  }
  return { provider, send }
}

const commented = (action: string, id: number, body: string, user = owner, updated?: string) => ({ action, comment: comment(id, body, user, updated), issue, repository, sender: user })

it('takes a webhook signed with the webhook secret, and refuses one signed with another or not at all', async () => {
  const { provider, send } = setup()
  const taken = await send('issue_comment', commented('created', 77, 'looks good', ada))
  expect(taken.status).toBe(200)
  expect(taken.events).toMatchObject([{ kind: 'message', thread: 'github:acme/www:100', message: '77', text: 'looks good' }])

  const forged = await send('issue_comment', commented('created', 78, 'forged', ada), 'another-secret')
  expect(forged).toEqual({ status: 401, events: [] })

  const unsigned = new Request('https://board.test/webhooks/github', {
    method: 'POST', body: JSON.stringify(commented('created', 79, 'unsigned', ada)), headers: { 'content-type': 'application/json', 'x-github-event': 'issue_comment' },
  })
  const received: ReceivedEvent[] = []
  expect((await provider.receive('github', unsigned, async (e) => void received.push(e))).status).toBe(401)
  expect(received).toEqual([])
})

it("says a connector needs @vercel/connect when it's used without it, and only then", async () => {
  const provider = github('github/acme', repos({ 'acme/www': 'dev' }))
  await expect(provider.post('acme/www:100', 'thread', { markdown: 'from the board' })).rejects.toThrow("couldn't load @vercel/connect, which a Vercel Connect connector needs")
  expect(calls).toEqual([])
})

it('refuses to be made without a token or a webhook secret', () => {
  expect(() => github({ token: '', webhookSecret: secret }, repos({}))).toThrow('github needs a token')
  expect(() => github({ token, webhookSecret: '' }, repos({}))).toThrow('github needs the webhook secret')
  // @ts-expect-error a token and an adapter are two ways to say who the board is on GitHub
  const both: GitHubOptions = { token, webhookSecret: secret, adapter: 'github/acme' }
  // @ts-expect-error a token comes with the secret its webhooks are signed with
  const unsigned: GitHubOptions = { token }
  void [both, unsigned]
})

it("calls GitHub with the token, at GitHub's API or the one it's given", async () => {
  const { provider } = setup()
  await provider.post('acme/www:100', 'thread', { markdown: 'from the board' })
  expect(calls.find((call) => call.method === 'POST')).toMatchObject({ path: '/repos/acme/www/issues/100/comments', authorization: `token ${token}`, body: { body: 'from the board' } })

  calls.length = 0
  const enterprise = github({ token, webhookSecret: secret, apiUrl: 'https://github.acme.test/api/v3' }, repos({ 'acme/www': 'dev' }))
  await enterprise.post('acme/www:100', 'thread', { markdown: 'from the board' })
  expect(calls.find((call) => call.method === 'POST')?.path).toBe('/api/v3/repos/acme/www/issues/100/comments')
})

it("brings in what the token's user writes on GitHub: comments, review comments, and their edits and deletes", async () => {
  const { send } = setup()
  const written = await send('issue_comment', commented('created', 77, 'I wrote this on GitHub'))
  expect(written.events).toMatchObject([{ kind: 'message', thread: 'github:acme/www:100', message: '77', text: 'I wrote this on GitHub', author: { id: 'github:user:501', handle: 'patt', isBot: false } }])

  const review = { ...comment(88, 'nit: rename'), path: 'src/index.ts', line: 3 }
  const inline = await send('pull_request_review_comment', { action: 'created', comment: review, pull_request: { number: 100 }, repository, sender: owner })
  expect(inline.events).toMatchObject([{ kind: 'message', thread: 'github:acme/www:100', subthread: 'github:acme/www:100:rc:88', message: '88', context: 'src/index.ts:3' }])

  const edited = await send('issue_comment', commented('edited', 77, 'I rewrote this on GitHub', owner, '2026-11-20T10:05:00Z'))
  expect(edited.events).toMatchObject([{ kind: 'edited', message: '77', text: 'I rewrote this on GitHub' }])

  const deleted = await send('issue_comment', commented('deleted', 77, 'I rewrote this on GitHub'))
  expect(deleted.events).toMatchObject([{ kind: 'deleted', thread: 'github:acme/www:100', message: '77' }])
})

it("brings in a PR's and an issue's life when the token's user is who acts", async () => {
  const { send } = setup()
  const opened = await send('pull_request', { action: 'opened', pull_request: pull, repository, sender: owner })
  expect(opened.events).toMatchObject([{ kind: 'lifecycle', type: 'pr.opened', channel: 'github:acme/www:pulls', thread: 'github:acme/www:100', createRoot: true, labels: { pr: 'acme/www#100', state: 'open', head: 'a1b2c3d4' }, author: { id: 'github:user:501' } }])

  const approved = await send('pull_request_review', { action: 'submitted', pull_request: pull, review: { state: 'approved', body: 'ship it' }, repository, sender: owner })
  expect(approved.events).toMatchObject([{ kind: 'lifecycle', type: 'review.submitted', reply: 'approved by patt\n\nship it', labels: { review: 'approved' } }])

  const merged = await send('pull_request', { action: 'closed', pull_request: { ...pull, merged: true }, repository, sender: owner })
  expect(merged.events).toMatchObject([{ kind: 'lifecycle', type: 'pr.closed', reply: 'merged by patt', labels: { state: 'merged' } }])

  const filed = await send('issues', { action: 'opened', issue: { number: 7, title: 'Flaky checkout test', html_url: 'https://github.com/acme/www/issues/7', labels: [{ name: 'bug' }], assignees: [owner] }, repository, sender: owner })
  expect(filed.events).toMatchObject([{ kind: 'lifecycle', type: 'issue.opened', channel: 'github:acme/www:issues', thread: 'github:acme/www:issue:7', createRoot: true, labels: { issue: 'acme/www#7', state: 'open', 'tag.bug': 'bug', 'assignee.patt': 'patt' } }])
})

it("leaves out the comment the board posted, though it's by the token's user, even when its webhook comes before GitHub answers the post", async () => {
  const { provider, send } = setup()
  let answer!: () => void
  hold = new Promise<void>((resolve) => { answer = resolve })
  const posting = provider.post('acme/www:100', 'thread', { markdown: '**julian**: on it' })
  await vi.waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true))
  const echoing = send('issue_comment', commented('created', 9001, '**julian**: on it'))
  answer()
  expect(await posting).toMatchObject({ thread: 'acme/www:100', message: '9001' })
  expect((await echoing).events).toEqual([])

  const theirs = await send('issue_comment', commented('created', 9002, 'and I wrote this one myself'))
  expect(theirs.events).toMatchObject([{ kind: 'message', message: '9002' }])
})

it("doesn't hold the token user's webhooks behind a post GitHub never answers", async () => {
  const { provider, send } = setup()
  await send('issue_comment', commented('created', 76, 'first', ada))
  vi.useFakeTimers()
  try {
    hold = new Promise<void>(() => {})
    void provider.post('acme/www:100', 'thread', { markdown: '**julian**: on it' }).catch(() => {})
    await vi.waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true))
    const sending = send('issue_comment', commented('created', 77, 'I wrote this on GitHub'))
    await vi.advanceTimersByTimeAsync(5000)
    expect((await sending).events).toMatchObject([{ kind: 'message', message: '77' }])
  } finally {
    vi.useRealTimers()
  }
})

it("keeps a thread in step both ways as the token's user: their comment lands once, a board reply goes out once, and neither it nor its edit comes back", async () => {
  const store = memory()
  const mounted = () => testBoard({ store, sync: { github: github({ token, webhookSecret: secret }, repos({ 'acme/www': mirror('dev') })) } })
  const board = mounted()
  const julian = caller(board.fetch, await personToken())
  const webhook = async (on: { fetch(request: Request): Promise<Response> }, event: string, payload: unknown) => expect((await on.fetch(signed(event, payload, `${BOARD_URL}/webhooks/github`))).status).toBe(200)
  const roots = async () => ((await julian('GET', '/messages?channel=dev')).body.messages as { id: string; re: string | null }[]).filter((message) => message.re === null)
  const texts = async () => {
    const [root] = await roots()
    if (!root) return []
    const { message, replies } = (await julian('GET', `/messages/${root.id}`)).body as { message: { text: string }; replies: { text: string; deleted?: boolean }[] }
    return [message.text, ...replies.filter((reply) => !reply.deleted).map((reply) => reply.text)]
  }

  await webhook(board, 'pull_request', { action: 'opened', pull_request: pull, repository, sender: ada })
  await vi.waitFor(async () => expect(await texts()).toEqual([pullRoot]))
  const root = (await roots())[0]!

  await webhook(board, 'issue_comment', commented('created', 77, 'I wrote this on GitHub'))
  await vi.waitFor(async () => expect(await texts()).toContain('I wrote this on GitHub'))

  const reply = (await julian('POST', '/messages', { re: root.id, text: 'on it' })).body.message as { id: string }
  await vi.waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1))
  const posted = String(calls.find((call) => call.method === 'POST')!.body!.body)
  expect(posted).toContain('on it')
  await webhook(board, 'issue_comment', commented('created', 9001, posted))

  await julian('POST', `/messages/${reply.id}/edit`, { text: 'on it, fix is up' })
  await vi.waitFor(() => expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1))
  const patched = String(calls.find((call) => call.method === 'PATCH')!.body!.body)
  await webhook(board, 'issue_comment', commented('edited', 9001, patched, owner, '2026-11-20T10:05:00Z'))

  const restarted = mounted()
  await webhook(restarted, 'issue_comment', commented('created', 9001, patched))
  await webhook(restarted, 'issue_comment', commented('edited', 9001, `${patched} (edited on GitHub)`, owner, '2026-11-20T10:09:00Z'))
  await webhook(restarted, 'issue_comment', commented('created', 78, 'thanks'))

  await vi.waitFor(async () => expect(await texts()).toContain('thanks'))
  expect(await texts()).toEqual([pullRoot, 'I wrote this on GitHub', 'on it, fix is up', 'thanks'])
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
})
