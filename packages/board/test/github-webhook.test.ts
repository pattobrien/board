import { createHmac } from 'node:crypto'
import { createGitHubAdapter } from '@chat-adapter/github'
import { afterEach, expect, it, vi } from 'vitest'
import { block } from '../src/contract/blocks.ts'
import { github, repos } from '../src/sync/github.ts'
import type { ReceivedEvent } from '../src/sync/provider.ts'

const secret = 'test-secret'
const repository = { id: 1, name: 'board', full_name: 'vercel/board', owner: { id: 2, login: 'vercel' } }
const vercel = { id: 35613825, login: 'vercel[bot]', type: 'Bot' }

function setup() {
  const adapter = createGitHubAdapter({ token: 'ghp_test', webhookSecret: secret, userName: 'acme-agents[bot]', botUserId: 1 })
  const provider = github({ adapter }, repos({ 'vercel/board': 'dev' }))
  return async (event: string, payload: unknown) => {
    const body = JSON.stringify(payload)
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
    const request = new Request('https://board.test/webhooks/github', {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': `${event}:${Math.random()}`, 'x-hub-signature-256': signature },
    })
    const received: ReceivedEvent[] = []
    const response = await provider.receive('github', request, async (e) => void received.push(e))
    expect(response.status).toBe(200)
    return received
  }
}

const comment = (body: string, updated = '2026-10-07T19:51:48Z') => ({
  id: 77, body, user: vercel, created_at: '2026-10-07T19:51:48Z', updated_at: updated,
  html_url: 'https://github.com/vercel/board/pull/100#issuecomment-77',
})
const issue = { number: 100, title: 'slack: agents post under their own name', pull_request: { url: 'x' } }

it('syncs an edited PR comment, like the Vercel deployment comment moving from Building to Ready', async () => {
  const send = setup()
  const [created] = await send('issue_comment', { action: 'created', comment: comment('Building'), issue, repository, sender: vercel })
  expect(created?.event).toMatchObject({ kind: 'message', thread: 'github:vercel/board:100', message: '77', text: 'Building' })

  const edited = await send('issue_comment', {
    action: 'edited', comment: comment('Ready', '2026-10-07T19:53:10Z'), changes: { body: { from: 'Building' } }, issue, repository, sender: vercel,
  })
  expect(edited).toHaveLength(1)
  expect(edited[0]!.event).toMatchObject({ kind: 'edited', thread: 'github:vercel/board:100', message: '77', text: 'Ready' })
})

it('syncs a deleted PR comment', async () => {
  const send = setup()
  const deleted = await send('issue_comment', { action: 'deleted', comment: comment('Ready'), issue, repository, sender: vercel })
  expect(deleted).toHaveLength(1)
  expect(deleted[0]!.event).toMatchObject({ kind: 'deleted', thread: 'github:vercel/board:100', message: '77' })
})

it('syncs an edited inline review comment into its review thread', async () => {
  const send = setup()
  const review = { ...comment('nit: rename', '2026-10-07T19:53:10Z'), id: 88, path: 'src/index.ts', line: 3, user: { id: 42, login: 'grace', type: 'User' } }
  const edited = await send('pull_request_review_comment', {
    action: 'edited', comment: review, pull_request: { number: 100 }, repository, sender: review.user,
  })
  expect(edited[0]?.event).toMatchObject({ kind: 'edited', thread: 'github:vercel/board:100', subthread: 'github:vercel/board:100:rc:88', message: '88', text: 'nit: rename' })
})

it("ignores edits to the board's own comments, which it already has", async () => {
  const send = setup()
  const own = { ...comment('from the board', '2026-10-07T19:53:10Z'), user: { id: 1, login: 'acme-agents[bot]', type: 'Bot' } }
  expect(await send('issue_comment', { action: 'edited', comment: own, issue, repository, sender: own.user })).toEqual([])
  const theirs = { ...own, user: vercel }
  const [edited] = await send('issue_comment', { action: 'edited', comment: theirs, issue, repository, sender: vercel })
  expect(edited?.event).toMatchObject({ kind: 'edited', message: '77', text: 'from the board' })
})

const pull = { number: 100, title: 'slack: agents post under their own name', html_url: 'https://github.com/vercel/board/pull/100', draft: false, merged: false, head: { sha: 'a1b2c3d' }, labels: [], assignees: [] }
const grace = { id: 42, login: 'grace', type: 'User' }
const mergeable = {
  state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  latestOpinionatedReviews: { nodes: [] as { state: string }[] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } as { state: string } | null } }] },
}
const checks = (state: string | null) => ({ commits: { nodes: [{ commit: { statusCheckRollup: state ? { state } : null } }] } })

/** GitHub's GraphQL API, answering every query with `pullRequest`: how many times it was asked. */
function githubSays(pullRequest: unknown, status = 200) {
  const asked = { times: 0 }
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(new Request(input, init).url)
    if (pathname !== '/graphql') throw new Error(`unexpected GitHub call: ${pathname}`)
    asked.times += 1
    return new Response(JSON.stringify(status === 200 ? { data: { repository: { pullRequest } } } : { message: 'Bad credentials' }), { status, headers: { 'content-type': 'application/json' } })
  })
  return asked
}
afterEach(() => vi.unstubAllGlobals())

const lifecycleOf = (received: ReceivedEvent[]) => {
  const [first] = received
  if (first?.event.kind !== 'lifecycle') throw new Error('expected one lifecycle event')
  return first.event
}

it("draws a PR's root with a github-pr@1 block: its repository, number, title and link", async () => {
  githubSays(mergeable)
  const opened = lifecycleOf(await setup()('pull_request', { action: 'opened', pull_request: pull, repository, sender: grace }))
  expect(opened).toMatchObject({ type: 'pr.opened', title: `PR #100: ${pull.title}`, url: pull.html_url, createRoot: true })
  expect(opened.body).toBe(block('github-pr@1', { repository: 'vercel/board', number: 100, title: pull.title, url: pull.html_url }))
})

it.each([
  { why: 'GitHub would merge it', pullRequest: mergeable, merge: 'ready' },
  { why: 'it has no checks and GitHub would merge it', pullRequest: { ...mergeable, ...checks(null) }, merge: 'ready' },
  { why: 'it conflicts with its base', pullRequest: { ...mergeable, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, merge: 'blocked' },
  { why: 'a check failed', pullRequest: { ...mergeable, mergeStateStatus: 'UNSTABLE', ...checks('FAILURE') }, merge: 'blocked' },
  { why: 'a review asks for changes', pullRequest: { ...mergeable, latestOpinionatedReviews: { nodes: [{ state: 'APPROVED' }, { state: 'CHANGES_REQUESTED' }] } }, merge: 'blocked' },
  { why: "a rule of the repo's holds it", pullRequest: { ...mergeable, mergeStateStatus: 'BLOCKED' }, merge: 'blocked' },
])('labels an open PR merge=$merge when $why', async ({ pullRequest, merge }) => {
  githubSays(pullRequest)
  const opened = lifecycleOf(await setup()('pull_request', { action: 'opened', pull_request: pull, repository, sender: grace }))
  expect(opened.labels).toMatchObject({ pr: 'vercel/board#100', state: 'open', merge })
  expect(opened.unset).not.toContain('merge')
})

it.each([
  { why: 'its checks are running', pullRequest: { ...mergeable, mergeStateStatus: 'BLOCKED', ...checks('PENDING') } },
  { why: "GitHub hasn't worked out whether it merges", pullRequest: { ...mergeable, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' } },
  { why: 'GitHub no longer has it', pullRequest: null },
])('unsets merge on an open PR while $why', async ({ pullRequest }) => {
  githubSays(pullRequest)
  const pushed = lifecycleOf(await setup()('pull_request', { action: 'synchronize', pull_request: pull, repository, sender: grace }))
  expect(pushed.labels).not.toHaveProperty('merge')
  expect(pushed.unset).toContain('merge')
})

it('reads merge again after a review and after a workflow run, which change it without a PR event', async () => {
  const asked = githubSays({ ...mergeable, latestOpinionatedReviews: { nodes: [{ state: 'CHANGES_REQUESTED' }] } })
  const send = setup()
  const reviewed = lifecycleOf(await send('pull_request_review', { action: 'submitted', review: { state: 'changes_requested', body: 'rename this' }, pull_request: pull, repository, sender: grace }))
  expect(reviewed.labels).toMatchObject({ review: 'changes_requested', merge: 'blocked' })

  githubSays(mergeable)
  const passed = lifecycleOf(await send('workflow_run', {
    action: 'completed', repository,
    workflow_run: { id: 7, name: 'CI', path: '.github/workflows/ci.yml', conclusion: 'success', head_sha: 'a1b2c3d', pull_requests: [{ number: 100, head: { sha: 'a1b2c3d' } }] },
  }))
  expect(passed).toMatchObject({ type: 'ci.passed', labels: { merge: 'ready' } })
  expect(asked.times).toBe(1)
})

it.each([
  { action: 'converted_to_draft', pull_request: { ...pull, draft: true } },
  { action: 'closed', pull_request: { ...pull, merged: true } },
])('unsets merge on a PR that is $action, without asking GitHub', async ({ action, pull_request }) => {
  const asked = githubSays(mergeable)
  const event = lifecycleOf(await setup()('pull_request', { action, pull_request, repository, sender: grace }))
  expect(event.labels).not.toHaveProperty('merge')
  expect(event.unset).toContain('merge')
  expect(asked.times).toBe(0)
})

it("leaves merge as it was, and still imports the event, when GitHub can't be asked", async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    githubSays(null, 401)
    const opened = lifecycleOf(await setup()('pull_request', { action: 'opened', pull_request: pull, repository, sender: grace }))
    expect(opened).toMatchObject({ type: 'pr.opened', createRoot: true })
    expect(opened.labels).not.toHaveProperty('merge')
    expect(opened.unset).not.toContain('merge')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("couldn't read whether vercel/board#100 can merge"), expect.anything())
  } finally {
    warn.mockRestore()
  }
})

it('leaves an issue without merge, and never asks GitHub about one', async () => {
  const asked = githubSays(mergeable)
  const opened = lifecycleOf(await setup()('issues', { action: 'opened', issue: { number: 7, title: 'Flaky import', html_url: 'https://github.com/vercel/board/issues/7', labels: [], assignees: [] }, repository, sender: grace }))
  expect(opened.labels).toMatchObject({ issue: 'vercel/board#7', state: 'open' })
  expect(opened.labels).not.toHaveProperty('merge')
  expect(opened.body ?? null).toBeNull()
  expect(asked.times).toBe(0)
})
