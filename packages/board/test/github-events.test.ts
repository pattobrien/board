import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { connector, githubEvents } from '../src/sync/connect.ts'
import { into } from '../src/sync/fn.ts'
import { BOARD_URL, caller, personToken, PROJECT_ID, testBoard, testKeys, triggerToken, VERCEL_ISS } from './harness.ts'

// Vercel's issuer, as the network serves it: its discovery document and its keys. Nothing else is reachable,
// GitHub least of all: a read of it would fail the test.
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

type Message = { id: string; text: string; re: string | null; labels: Record<string, string>; author: { name: string } | null; deleted: boolean; origin: { context: string | null } | null }

async function setup() {
  const board = testBoard({ sync: { github: connector('github/acme', into('prs'), { read: githubEvents }) } })
  const call = caller(board.fetch, await personToken())
  let sent = 0
  /** A GitHub webhook as Connect forwards it: GitHub's body, Connect's token, and GitHub's own delivery ID and event name as what Connect names it with. */
  const forward = async (event: string, payload: unknown, id = `delivery-${++sent}`) =>
    board.fetch(new Request(`${BOARD_URL}/webhooks/github`, {
      method: 'POST',
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
      headers: { 'content-type': 'application/json', 'x-trigger-event-id': id, 'x-trigger-event-type': event, authorization: `Bearer ${await triggerToken('github/acme')}` },
    }))
  const read = async () => (await call('GET', '/messages?channel=prs')).body.messages as Message[]
  /** The channel once it holds `count` messages, oldest first. */
  const landed = async (count: number) => {
    await vi.waitFor(async () => expect(await read()).toHaveLength(count))
    return read()
  }
  return { forward, read, landed }
}

const ada = { login: 'ada', id: 42, type: 'User', avatar_url: 'https://avatars.example/ada' }
const grace = { login: 'grace', id: 43, type: 'User', avatar_url: 'https://avatars.example/grace' }
const web = { id: 9001, name: 'web', full_name: 'acme/web', owner: { login: 'acme' } }
const URL7 = 'https://github.com/acme/web/pull/7'

/** acme/web#7 as a `pull_request` webhook carries it. */
const pr = (more: Record<string, unknown> = {}) => ({
  number: 7, title: 'Cache the session', html_url: URL7, state: 'open', draft: false, merged: false, user: ada,
  head: { sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' }, labels: [{ name: 'bug' }], assignees: [grace], ...more,
})
/** acme/web#7 as a comment's webhook carries it: an issue, which names the PR it is. */
const prAsIssue = (more: Record<string, unknown> = {}) => ({
  number: 7, title: 'Cache the session', html_url: URL7, state: 'open', draft: false, user: ada,
  labels: [{ name: 'bug' }], assignees: [grace], pull_request: { merged_at: null }, ...more,
})
const opened = { action: 'opened', pull_request: pr(), repository: web, sender: ada }
const commented = (id: number, body: string, more: Record<string, unknown> = {}) =>
  ({ action: 'created', comment: { id, body, user: grace }, issue: prAsIssue(), repository: web, sender: grace, ...more })

it('opens a thread for a new PR: its number, title, and link, by whoever opened it, labeled with what it is', async () => {
  const { forward, landed } = await setup()
  expect((await forward('pull_request', opened)).status).toBe(200)
  const [root] = await landed(1)
  expect(root!.text).toBe(`PR #7: Cache the session\n${URL7}`)
  expect([root!.re, root!.author?.name]).toEqual([null, 'ada'])
  expect(root!.labels).toMatchObject({ pr: 'acme/web#7', state: 'open', head: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'tag.bug': 'bug', 'assignee.grace': 'grace' })
})

it("lands a comment as a reply in its PR's thread, by whoever wrote it", async () => {
  const { forward, landed } = await setup()
  await forward('pull_request', opened)
  await forward('issue_comment', commented(501, 'Can we split this?'))
  const [root, reply] = await landed(2)
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['Can we split this?', root!.id, 'grace'])
})

it("opens the thread from a comment's own webhook for a PR the board hasn't seen, by whoever opened the PR", async () => {
  const { forward, landed } = await setup()
  // A draft, which only the comment's webhook says: nothing is read from GitHub.
  await forward('issue_comment', commented(501, 'Can we split this?', { issue: prAsIssue({ draft: true }) }))
  const [root, reply] = await landed(2)
  expect(root!.text).toBe(`PR #7: Cache the session\n${URL7}`)
  expect([root!.re, root!.author?.name]).toEqual([null, 'ada'])
  expect(root!.labels).toMatchObject({ pr: 'acme/web#7', state: 'draft', 'tag.bug': 'bug', 'assignee.grace': 'grace' })
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['Can we split this?', root!.id, 'grace'])
  // The next comment joins the thread the first one made.
  await forward('issue_comment', commented(502, 'Split in two.'))
  const [, , second] = await landed(3)
  expect([second!.text, second!.re]).toEqual(['Split in two.', root!.id])
})

it("says a merged PR's state on the root a later comment opens", async () => {
  const { forward, landed } = await setup()
  await forward('issue_comment', commented(501, 'Late to this.', { issue: prAsIssue({ state: 'closed', pull_request: { merged_at: '2026-01-05T10:00:00Z' } }) }))
  const [root] = await landed(2)
  expect(root!.labels).toMatchObject({ pr: 'acme/web#7', state: 'merged' })
})

it("lands a comment on a line of code as a reply in its PR's thread, with its file and line", async () => {
  const { forward, landed } = await setup()
  await forward('pull_request', opened)
  await forward('pull_request_review_comment', {
    action: 'created', comment: { id: 601, body: 'This leaks the token.', user: grace, path: 'src/auth.ts', line: 42 },
    pull_request: pr(), repository: web, sender: grace,
  })
  const [root, reply] = await landed(2)
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['This leaks the token.', root!.id, 'grace'])
  // Which line it is on is kept with it.
  expect(reply!.origin?.context).toBe('src/auth.ts:42')
})

it("follows a comment's edit, and its delete", async () => {
  const { forward, landed, read } = await setup()
  await forward('pull_request', opened)
  await forward('issue_comment', commented(501, 'Can we split this?'))
  const [, reply] = await landed(2)
  await forward('issue_comment', { ...commented(501, 'Can we split this in two?'), action: 'edited' })
  await vi.waitFor(async () => expect((await read())[1]!.text).toBe('Can we split this in two?'))
  expect((await read())[1]!.deleted).toBe(false)
  await forward('issue_comment', { ...commented(501, 'Can we split this in two?'), action: 'deleted' })
  await vi.waitFor(async () => expect((await read()).find(({ id }) => id === reply!.id)?.deleted).toBe(true))
})

it('says a review and a merge as replies, by whoever did them, and moves the labels with them', async () => {
  const { forward, landed, read } = await setup()
  await forward('pull_request', opened)
  await forward('pull_request_review', { action: 'submitted', review: { state: 'approved', body: 'Ship it.' }, pull_request: pr(), repository: web, sender: grace })
  const [root, review] = await landed(2)
  expect([review!.text, review!.re, review!.author?.name]).toEqual(['approved by grace\n\nShip it.', root!.id, 'grace'])
  await forward('pull_request', { action: 'closed', pull_request: pr({ state: 'closed', merged: true }), repository: web, sender: ada })
  const [, , merge] = await landed(3)
  expect([merge!.text, merge!.re, merge!.author?.name]).toEqual(['merged by ada', root!.id, 'ada'])
  expect((await read())[0]!.labels).toMatchObject({ review: 'approved', state: 'merged' })
})

it('opens a thread for a new issue, beside the PRs', async () => {
  const { forward, landed } = await setup()
  await forward('pull_request', opened)
  await forward('issues', {
    action: 'opened', repository: web, sender: grace,
    issue: { number: 8, title: 'Login loops', html_url: 'https://github.com/acme/web/issues/8', state: 'open', user: grace, labels: [], assignees: [] },
  })
  const [, issue] = await landed(2)
  expect([issue!.text, issue!.re, issue!.author?.name]).toEqual(['Issue #8: Login loops\nhttps://github.com/acme/web/issues/8', null, 'grace'])
  expect(issue!.labels).toMatchObject({ issue: 'acme/web#8', state: 'open' })
})

it('keeps a PR in its thread when its repo is renamed, and gives a repo that takes the old name threads of its own', async () => {
  const { forward, landed } = await setup()
  await forward('pull_request', opened)
  const [root] = await landed(1)
  // The same repo under a new name: its ID says it is the same.
  await forward('issue_comment', commented(501, 'Still here.', { repository: { ...web, name: 'site', full_name: 'acme/site' } }))
  const [, reply] = await landed(2)
  expect(reply!.re).toBe(root!.id)
  // Another repo that took the old name, with a PR of the same number.
  await forward('issue_comment', commented(701, 'A different PR.', { repository: { ...web, id: 9002 } }))
  const [, , other, comment] = await landed(4)
  expect([other!.re, comment!.re]).toEqual([null, other!.id])
})

it("lands a failed workflow run as a reply on the PR it ran for, by GitHub Actions, and labels it", async () => {
  const { forward, landed, read } = await setup()
  await forward('pull_request', opened)
  await forward('workflow_run', {
    action: 'completed', repository: web, sender: ada,
    workflow_run: {
      name: 'check', path: '.github/workflows/check.yml', conclusion: 'failure', head_sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      html_url: 'https://github.com/acme/web/actions/runs/1', pull_requests: [{ number: 7, head: { sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' } }],
    },
  })
  const [root, reply] = await landed(2)
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['check failed on web#7 at a1b2c3d: https://github.com/acme/web/actions/runs/1', root!.id, 'github-actions[bot]'])
  expect((await read())[0]!.labels).toMatchObject({ 'ci.9001-7.check': 'failure' })
})

it('takes an event about no PR or issue, and one whose body it cannot read, and lands nothing', async () => {
  const { forward, read, landed } = await setup()
  expect((await forward('push', { ref: 'refs/heads/main', repository: web, sender: ada })).status).toBe(200)
  expect((await forward('pull_request', { action: 'opened', repository: web, sender: ada })).status).toBe(200)
  expect((await forward('issue_comment', 'not a webhook')).status).toBe(200)
  // One that is a PR's lands, so the others were read and dropped, not lost on the way.
  await forward('pull_request', opened)
  await landed(1)
  expect(await read()).toHaveLength(1)
})
