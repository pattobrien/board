import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReceivedEvent } from '../src/sync/provider.ts'

const connect = vi.hoisted(() => ({ loaded: 0, asked: [] as string[] }))
vi.mock('@vercel/connect/chat', () => {
  connect.loaded++
  const config = (connector: string) => ({
    token: async () => {
      connect.asked.push(connector)
      return `connect-token-for-${connector}`
    },
    webhookVerifier: async (request: Request) => {
      if (request.headers.get('authorization') !== 'Bearer vercel-oidc') throw new Error('not from Vercel Connect')
      return true
    },
  })
  return {
    connectGitHubAdapter: (connector: string) => ({ installationToken: config(connector).token, webhookVerifier: config(connector).webhookVerifier }),
    connectLinearAdapter: (connector: string) => ({ accessToken: config(connector).token, webhookVerifier: config(connector).webhookVerifier }),
  }
})

const { github, repos } = await import('../src/sync/github.ts')
const { linear, teams } = await import('../src/sync/linear.ts')

const calls: { url: string; authorization: string | null }[] = []
beforeEach(() => {
  calls.length = 0
  connect.asked.length = 0
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    calls.push({ url: request.url, authorization: request.headers.get('authorization') })
    const answer = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
    if (request.url.endsWith('/repos/acme/www/issues/100/comments')) return answer({ id: 9001, body: 'x', user: { id: 7, login: 'acme[bot]', type: 'Bot' }, created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-20T10:00:00Z' }, 201)
    if (new URL(request.url).hostname === 'api.linear.app') {
      const { query } = (await request.json()) as { query: string }
      if (query.includes('LinearAdapterViewerOrganization')) return answer({ data: { viewer: { id: 'bot-user', displayName: 'board', organization: { id: 'org-1' } } } })
      if (/query teams/i.test(query)) return answer({ data: { teams: { nodes: [{ id: 'team-eng', key: 'ENG', name: 'Engineering' }], pageInfo: { hasNextPage: false } } } })
    }
    throw new Error(`unexpected call: ${request.method} ${request.url}`)
  })
})
afterEach(() => vi.unstubAllGlobals())

const forwarded = (url: string, payload: unknown, headers: Record<string, string>) =>
  new Request(url, { method: 'POST', body: JSON.stringify(payload), headers: { 'content-type': 'application/json', ...headers } })

it('loads Vercel Connect only once a connector is used, never to make the entry', () => {
  github('github/acme', repos({ 'acme/www': 'dev' }))
  linear('linear/acme', teams({ ENG: 'dev' }))
  expect(connect.loaded).toBe(0)
})

it("calls GitHub with the connector's token, and takes only the webhooks Vercel Connect forwards", async () => {
  const provider = github({ adapter: 'github/acme', botUserId: 7 }, repos({ 'acme/www': 'dev' }))
  await provider.post('acme/www:100', 'thread', { markdown: 'from the board' })
  expect(connect.asked).toContain('github/acme')
  expect(calls.find((call) => call.url.endsWith('/comments'))?.authorization).toBe('token connect-token-for-github/acme')

  const payload = {
    action: 'created', issue: { number: 100, title: 'Read line numbers out', pull_request: { url: 'x' } },
    comment: { id: 77, body: 'looks good', user: { id: 42, login: 'ada', type: 'User' }, created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-20T10:00:00Z' },
    repository: { id: 1, name: 'www', full_name: 'acme/www', owner: { id: 2, login: 'acme' } }, sender: { id: 42, login: 'ada', type: 'User' },
  }
  const received: ReceivedEvent[] = []
  const emit = async (event: ReceivedEvent) => void received.push(event)
  const refused = await provider.receive('github', forwarded('https://board.test/webhooks/github', payload, { 'x-github-event': 'issue_comment' }), emit)
  expect(refused.status).toBe(401)
  expect(received).toEqual([])
  const taken = await provider.receive('github', forwarded('https://board.test/webhooks/github', payload, { 'x-github-event': 'issue_comment', authorization: 'Bearer vercel-oidc' }), emit)
  expect(taken.status).toBe(200)
  expect(received.map((r) => r.event)).toMatchObject([{ kind: 'message', thread: 'github:acme/www:100', message: '77', text: 'looks good' }])
})

it("calls Linear with the connector's token, and takes only the webhooks Vercel Connect forwards", async () => {
  const provider = linear('linear/acme', teams({ ENG: 'dev' }))
  await expect(provider.resolveChannel('eng')).resolves.toBe('ENG')
  expect(connect.asked).toContain('linear/acme')
  expect(calls.at(-1)?.authorization).toBe('Bearer connect-token-for-linear/acme')

  const payload = {
    type: 'Comment', action: 'create', organizationId: 'org-1', webhookTimestamp: Date.now(), url: 'https://linear.app/acme/issue/ENG-12/sync#comment-1',
    data: { id: 'comment-1', body: 'looks good', issueId: 'issue-1', createdAt: '2026-11-20T10:00:00Z', updatedAt: '2026-11-20T10:00:00Z', user: { id: 'user-ada', name: 'Ada Lovelace', url: 'https://linear.app/acme/profiles/ada' } },
  }
  const received: ReceivedEvent[] = []
  const emit = async (event: ReceivedEvent) => void received.push(event)
  const refused = await provider.receive('linear', forwarded('https://board.test/webhooks/linear', payload, {}), emit)
  expect(refused.status).toBe(401)
  expect(received).toEqual([])
  const taken = await provider.receive('linear', forwarded('https://board.test/webhooks/linear', payload, { authorization: 'Bearer vercel-oidc' }), emit)
  expect(taken.status).toBe(200)
  expect(received.map((r) => r.event)).toMatchObject([{ kind: 'message', thread: 'linear:ENG:issue-1', message: 'comment-1', text: 'looks good' }])
})
