import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createTestHarness, type TestHarness } from 'wrangler'

const githubSecret = 'whsec-github'
const linearSecret = 'whsec-linear'
const ISSUE = '6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
const COMMENT = 'c0000000-0000-4000-8000-000000000001'

type Call = { api: 'github' | 'linear'; route: string; authorization: string | undefined; body: string }
const calls: Call[] = []

const api = createServer(async (request, response) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString()
  const send = (data: unknown, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  const path = request.url ?? ''
  if (path.startsWith('/github')) {
    const route = `${request.method} ${path.slice('/github'.length)}`
    calls.push({ api: 'github', route, authorization: request.headers.authorization, body: text })
    if (route === 'GET /user') return send({ id: 501, login: 'patt', type: 'User' })
    if (route === 'POST /repos/acme/www/issues/100/comments') return send({ id: 9001, body: (JSON.parse(text) as { body: string }).body, user: { id: 501, login: 'patt', type: 'User' }, created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-20T10:00:00Z' }, 201)
    return send({ message: `unexpected ${route}` }, 500)
  }
  const { query, variables } = JSON.parse(text) as { query: string; variables: { id?: string; input?: { body: string } } }
  calls.push({ api: 'linear', route: /(query|mutation)\s+(\w+)/.exec(query)?.[2] ?? 'unknown', authorization: request.headers.authorization, body: text })
  if (query.includes('LinearAdapterViewerOrganization')) return send({ data: { viewer: { id: 'owner-user', displayName: 'patt', organization: { id: 'org-1' } } } })
  if (/commentCreate\(/.test(query)) return send({ data: { commentCreate: { success: true, lastSyncId: 1, comment: { id: COMMENT } } } })
  if (/^\s*query comment\(/i.test(query)) return send({ data: { comment: { id: COMMENT, body: 'on it', createdAt: '2026-11-20T10:00:00.000Z', updatedAt: '2026-11-20T10:00:00.000Z', url: 'https://linear.app/acme/issue/ENG-12/x#comment-1', reactions: [] } } })
  if (/query BoardIssueAttached/.test(query)) return send({ data: { issues: { nodes: [] } } })
  return send({ errors: [{ message: 'unexpected Linear call' }] }, 500)
})

let server: TestHarness

beforeAll(async () => {
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  server = createTestHarness({
    root: fileURLToPath(new URL('./workerd', import.meta.url)),
    workers: [{
      configPath: './wrangler.jsonc',
      vars: { GITHUB_API_URL: `${base}/github`, LINEAR_API_URL: `${base}/linear/graphql` },
      secrets: { GITHUB_TOKEN: 'ghp_static', GITHUB_WEBHOOK_SECRET: githubSecret, LINEAR_API_KEY: 'lin_api_static', LINEAR_WEBHOOK_SECRET: linearSecret },
    }],
  })
  await server.listen()
}, 120_000)

afterAll(async () => {
  await server?.close()
  api.close()
})

type Answer = { status: number; events: Record<string, unknown>[] }
const answer = async (response: { json(): Promise<unknown> }) => (await response.json()) as Answer

const githubWebhook = async (event: string, payload: unknown, secret = githubSecret) => {
  const body = JSON.stringify(payload)
  return answer(await server.fetch('/webhooks/github', {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': crypto.randomUUID(), 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
  }))
}
const linearWebhook = async (payload: Record<string, unknown>, secret = linearSecret) => {
  const body = JSON.stringify({ organizationId: 'org-1', webhookId: 'hook-1', webhookTimestamp: Date.now(), ...payload })
  return answer(await server.fetch('/webhooks/linear', {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'linear-delivery': crypto.randomUUID(), 'linear-signature': createHmac('sha256', secret).update(body).digest('hex') },
  }))
}
const post = async (key: string, target: string, markdown: string) =>
  (await (await server.fetch(`/post/${key}`, { method: 'POST', body: JSON.stringify({ target, markdown }), headers: { 'content-type': 'application/json' } })).json()) as { thread: string; message: string }

const repository = { id: 1, name: 'www', full_name: 'acme/www', owner: { id: 2, login: 'acme' } }
const ada = { id: 42, login: 'ada', type: 'User' }
const owner = { id: 501, login: 'patt', type: 'User' }
const pull = { number: 100, title: 'Read line numbers out', html_url: 'https://github.com/acme/www/pull/100', draft: false, merged: false, user: ada, labels: [], assignees: [], head: { sha: 'a1b2c3d4' } }
const githubComment = (id: number, body: string, user: typeof ada) => ({
  action: 'created', comment: { id, body, user, created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-20T10:00:00Z' },
  issue: { number: 100, title: pull.title, pull_request: { url: 'x' } }, repository, sender: user,
})
const linearUrl = 'https://linear.app/acme/issue/ENG-12/sync-linear-to-the-board'
const linearComment = (id: string, body: string, user: string) => ({
  type: 'Comment', action: 'create', url: `${linearUrl}#comment-${id}`,
  data: { id, body, issueId: ISSUE, createdAt: '2026-11-20T10:00:00Z', updatedAt: '2026-11-20T10:00:00Z', user: { id: user, name: user, url: `https://linear.app/acme/profiles/${user}`, type: 'user' } },
})

it('runs in workerd', async () => {
  expect(await (await server.fetch('/runtime')).json()).toEqual({ userAgent: 'Cloudflare-Workers' })
})

it("takes GitHub's signed webhooks in workerd, refuses a forged one, and posts a reply with the token", async () => {
  expect(await githubWebhook('issue_comment', githubComment(77, 'looks good', ada))).toMatchObject({ status: 200, events: [{ kind: 'message', thread: 'github:acme/www:100', message: '77', text: 'looks good' }] })
  expect(await githubWebhook('issue_comment', githubComment(78, 'forged', ada), 'another-secret')).toEqual({ status: 401, events: [] })
  expect(await githubWebhook('issue_comment', githubComment(79, 'I wrote this on GitHub', owner))).toMatchObject({ status: 200, events: [{ kind: 'message', message: '79', author: { id: 'github:user:501' } }] })
  expect(await githubWebhook('pull_request', { action: 'opened', pull_request: pull, repository, sender: ada })).toMatchObject({ status: 200, events: [{ kind: 'lifecycle', type: 'pr.opened', thread: 'github:acme/www:100', createRoot: true }] })

  expect(await post('github', 'acme/www:100', '**julian**: on it')).toEqual({ thread: 'acme/www:100', message: '9001' })
  expect(calls.find((call) => call.route === 'POST /repos/acme/www/issues/100/comments')).toMatchObject({ authorization: 'token ghp_static', body: JSON.stringify({ body: '**julian**: on it' }) })
  expect(await githubWebhook('issue_comment', githubComment(9001, '**julian**: on it', owner))).toEqual({ status: 200, events: [] })
})

it("takes Linear's signed webhooks in workerd, refuses a forged one, and posts a reply with the API key", async () => {
  const thread = `linear:ENG:${ISSUE}`
  expect(await linearWebhook(linearComment('comment-1', 'Looks **good**', 'ada'))).toMatchObject({ status: 200, events: [{ kind: 'message', thread, message: 'comment-1', text: 'Looks **good**' }] })
  const forged = await linearWebhook(linearComment('comment-2', 'forged', 'ada'), 'another-secret')
  expect(forged.status).toBeGreaterThanOrEqual(400)
  expect(forged.events).toEqual([])
  expect(await linearWebhook(linearComment('comment-3', 'I wrote this on Linear', 'owner-user'))).toMatchObject({ status: 200, events: [{ kind: 'message', message: 'comment-3', author: { id: 'linear:user:owner-user' } }] })
  const issue = { id: ISSUE, identifier: 'ENG-12', title: 'Sync Linear to the board', url: linearUrl, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' } }
  expect(await linearWebhook({ type: 'Issue', action: 'create', url: linearUrl, data: issue, actor: { id: 'user-ada', name: 'Ada', type: 'user' } })).toMatchObject({ status: 200, events: [{ kind: 'lifecycle', type: 'issue.created', thread, createRoot: true }] })

  expect(await post('linear', `ENG:${ISSUE}`, '**julian**: on it')).toEqual({ thread: `ENG:${ISSUE}`, message: COMMENT })
  expect(calls.find((call) => call.route === 'createComment')).toMatchObject({ authorization: 'lin_api_static' })
  expect(await linearWebhook(linearComment(COMMENT, '**julian**: on it', 'owner-user'))).toEqual({ status: 200, events: [] })
})
