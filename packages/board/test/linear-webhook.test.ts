import { createHmac } from 'node:crypto'
import { createLinearAdapter } from '@chat-adapter/linear'
import type { Adapter } from 'chat'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { linear, teams, type LinearAttachmentEvent, type LinearDocumentEvent, type LinearEvent, type LinearPullRequest } from '../src/sync/linear.ts'
import { mirror, render, type SyncFn } from '../src/sync/fn.ts'
import type { ReceivedEvent } from '../src/sync/provider.ts'
import type { SyncResult } from '../src/sync/events.ts'
import { BOARD_URL, caller, personToken, testBoard } from './harness.ts'
import { NewLabels } from '../src/contract/schemas.ts'

const secret = 'test-secret'
const BOT = 'bot-user'
const ISSUE = '6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
const OPENED = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const ada = { id: 'user-ada', name: 'Ada Lovelace', url: 'https://linear.app/acme/profiles/ada', avatarUrl: 'https://avatars.test/ada.png', type: 'user' }
const board = { id: BOT, name: 'board', url: 'https://linear.app/acme/profiles/board', type: 'OauthClient' }
const issue = { id: ISSUE, identifier: 'ENG-12', title: 'Sync Linear to the board', url: 'https://linear.app/acme/issue/ENG-12/sync-linear-to-the-board' }
const thread = `linear:ENG:${ISSUE}`
const ATTACHMENT = '9c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f'
const PULL = '5d6e7f8a-9b0c-4d1e-8f2a-3b4c5d6e7f8a'
const DOCUMENT = '8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'
const attachment = { id: ATTACHMENT, issueId: ISSUE, title: 'Sync runbook', subtitle: 'How to replay a delivery', url: 'https://example.com/runbooks/sync', metadata: {}, sourceType: 'unknown', groupBySource: false }
const pull = {
  id: PULL, issueId: ISSUE, title: 'feat(sync): mirror Linear', subtitle: 'acme/web#93', url: 'https://github.com/acme/web/pull/93', sourceType: 'github', groupBySource: true,
  source: { type: 'github', pullRequestId: 'pull-93' },
  metadata: { number: 93, repoLogin: 'acme', repoName: 'web', status: 'open', draft: true, title: 'feat(sync): mirror Linear', branch: 'ada/eng-12-mirror-linear', url: 'https://github.com/acme/web/pull/93', linkKind: 'closes', mergedAt: null },
}
const integration = { id: 'integration-github', service: 'github', type: 'integration' }
const document = { id: DOCUMENT, issueId: ISSUE, title: 'Sync design', content: 'How the mirror works.', slugId: '0a1b2c3d4e5f' }
const documentUrl = 'https://linear.app/acme/document/sync-design-0a1b2c3d4e5f'

const readIssue = {
  ...issue, description: 'Line numbers are not read out.', createdAt: '2026-10-29T10:00:00Z', priority: 2, priorityLabel: 'High',
  state: { name: 'In Review' }, assignee: ada, creator: ada, project: { name: 'v0 Accessibility' }, labels: { nodes: [{ name: 'Screen reader' }] },
}
const readComment = (id: string, body: string, createdAt: string) => ({ id, body, createdAt, user: ada })
const readIssues = (variables: Record<string, unknown>) => ({
  nodes: [{ ...readIssue, comments: { nodes: [{ id: 'c1', createdAt: '2026-10-30T10:00:00Z' }] } }, { ...readIssue, id: 'other', identifier: 'ENG-13', title: 'Unassigned one', description: null, priority: 0, priorityLabel: 'No priority', assignee: null, labels: { nodes: [] }, comments: { nodes: [] } }],
  pageInfo: variables.after ? { hasNextPage: false, endCursor: null } : { hasNextPage: true, endCursor: 'cursor-2' },
})

// Linear's GraphQL API, answering by operation: who the app is, its teams, its issues, and what it creates.
const calls: { query: string; variables: Record<string, unknown> }[] = []
beforeEach(() => {
  calls.length = 0
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const { query, variables } = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> }
    calls.push({ query, variables })
    const answer = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } })
    if (query.includes('LinearAdapterViewerOrganization')) return answer({ viewer: { id: BOT, displayName: 'board', organization: { id: 'org-1' } } })
    if (/query teams/i.test(query)) return answer({ teams: { nodes: [{ id: 'team-eng', key: 'ENG', name: 'Engineering' }, { id: 'team-ops', key: 'OPS', name: 'Operations' }], pageInfo: { hasNextPage: false } } })
    if (/^\s*query issue\(/i.test(query)) {
      return answer({ issue: { ...issue, description: 'Comments and states, both ways.', priority: 2, priorityLabel: 'High', team: { id: 'team-eng' }, state: { id: 'state-todo' }, reactions: [], sharedAccess: { isShared: false, sharedWithCount: 0, viewerHasOnlySharedAccess: false, sharedWithUsers: [], disallowedIssueFields: [] } } })
    }
    if (/^\s*query workflowState\(/i.test(query)) return answer({ workflowState: { id: 'state-todo', name: 'Todo', type: 'unstarted', color: '#ccc', position: 1, team: { id: 'team-eng' } } })
    if (/issueCreate\(/.test(query)) return answer({ issueCreate: { success: true, lastSyncId: 1, issue: { id: OPENED } } })
    if (/issueUpdate\(/.test(query)) return answer({ issueUpdate: { success: true, lastSyncId: 2, issue: { id: OPENED } } })
    if (/^\s*query issue_labels\(/i.test(query)) return answer({ issue: { labels: { nodes: [{ id: 'label-1', name: 'Bug', color: '#f00' }], pageInfo: { hasNextPage: false } } } })
    if (/query BoardReadProject/.test(query)) return answer({ projects: { nodes: variables.slugId === 'aa87a7750b04' ? [{ id: 'project-1', name: 'v0 Accessibility', url: 'https://linear.app/acme/project/v0-accessibility-aa87a7750b04' }] : [] } })
    if (/query BoardReadIssues/.test(query)) return answer({ issues: readIssues(variables) })
    if (/query BoardReadIssue\(/.test(query)) {
      if (variables.id !== 'ENG-12') return answer({ issue: null })
      // Linear's pages come newest first: the board puts them in order.
      const comments = variables.after
        ? { nodes: [readComment('c1', 'first', '2026-10-30T10:00:00Z')], pageInfo: { hasNextPage: false, endCursor: null } }
        : { nodes: [readComment('c3', 'third', '2026-10-30T12:00:00Z'), readComment('c2', 'second', '2026-10-30T11:00:00Z')], pageInfo: { hasNextPage: true, endCursor: 'cursor-c' } }
      return answer({ issue: { ...readIssue, comments } })
    }
    throw new Error(`unexpected Linear call: ${query.slice(0, 80)}`)
  })
})
afterEach(() => vi.unstubAllGlobals())

const apiCalls = () => calls.filter((call) => !call.query.includes('LinearAdapterViewerOrganization'))

function setup(adapter: Adapter = createLinearAdapter({ apiKey: 'lin_api_test', webhookSecret: secret, userName: 'board' }) as unknown as Adapter, sync: SyncFn<LinearEvent> = teams({ ENG: 'dev' })) {
  const provider = linear({ adapter }, sync)
  const send = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify({ organizationId: 'org-1', webhookId: 'hook-1', webhookTimestamp: Date.now(), ...payload })
    const request = new Request('https://board.test/webhooks/linear', {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'linear-delivery': `delivery-${Math.random()}`, 'linear-signature': createHmac('sha256', secret).update(body).digest('hex') },
    })
    const received: ReceivedEvent[] = []
    const response = await provider.receive('linear', request, async (event) => void received.push(event))
    return { status: response.status, received }
  }
  return { provider, send }
}

const comment = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
  id, body, issueId: ISSUE, createdAt: '2026-10-26T22:00:00Z', updatedAt: '2026-10-26T22:00:00Z', user: ada,
  issue: { id: ISSUE, title: issue.title }, ...extra,
})

it('imports a comment into its issue thread, in its team channel', async () => {
  const { send } = setup()
  const { status, received } = await send({ type: 'Comment', action: 'create', url: `${issue.url}#comment-1`, data: comment('comment-1', 'Looks **good**') })
  expect(status).toBe(200)
  expect(received).toHaveLength(1)
  expect(received[0]!.event).toMatchObject({
    kind: 'message', channel: 'linear:ENG', thread, subthread: `${thread}:c:comment-1`,
    message: 'comment-1', text: 'Looks **good**',
    author: { id: 'linear:user:user-ada', handle: 'ada', name: 'Ada Lovelace', avatar: 'https://avatars.test/ada.png', isBot: false },
  })
})

it('keeps a reply in the comment thread it answers', async () => {
  const { send } = setup()
  const { received } = await send({ type: 'Comment', action: 'create', url: `${issue.url}#comment-2`, data: comment('comment-2', 'agreed', { parentId: 'comment-1' }) })
  expect(received[0]!.event).toMatchObject({ thread, subthread: `${thread}:c:comment-1`, message: 'comment-2' })
})

it("puts a comment in its issue's current team, from the comment's URL", async () => {
  const { send } = setup()
  const { received } = await send({ type: 'Comment', action: 'create', url: 'https://linear.app/acme/issue/OPS-3/sync-linear-to-the-board#comment-3', data: comment('comment-3', 'moved') })
  expect(received[0]!.event).toMatchObject({ channel: 'linear:OPS', thread: `linear:OPS:${ISSUE}` })
})

it('types a comment event as a comment, for sync functions', async () => {
  const { provider, send } = setup()
  const { received } = await send({ type: 'Comment', action: 'create', url: `${issue.url}#comment-1`, data: comment('comment-1', 'hi') })
  const event = provider.event({ id: '812', key: 'linear', event: received[0]!.event, raw: received[0]!.raw })
  expect(event).toMatchObject({ type: 'comment', platform: 'linear', channel: 'linear:ENG', thread, text: 'hi' })
})

it('syncs edited and deleted comments, which the adapter does not emit', async () => {
  const { send } = setup()
  const edited = await send({ type: 'Comment', action: 'update', url: `${issue.url}#comment-1`, data: comment('comment-1', 'Looks great') })
  expect(edited.received.map((r) => r.event)).toMatchObject([{ kind: 'edited', thread, message: 'comment-1', text: 'Looks great' }])
  const deleted = await send({ type: 'Comment', action: 'remove', url: `${issue.url}#comment-1`, data: comment('comment-1', 'Looks great') })
  expect(deleted.received.map((r) => r.event)).toMatchObject([{ kind: 'deleted', channel: 'linear:ENG', thread, message: 'comment-1' }])
})

it("ignores edits to the board's own comments, which it already has", async () => {
  const { send } = setup()
  const { received } = await send({ type: 'Comment', action: 'update', url: `${issue.url}#comment-9`, data: comment('comment-9', 'on it', { user: board }) })
  expect(received).toEqual([])
})

it('opens a thread for a new issue and labels its state', async () => {
  const { send } = setup()
  const data = { ...issue, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' } }
  const { received } = await send({ type: 'Issue', action: 'create', url: issue.url, data, actor: ada })
  expect(received.map((r) => r.event)).toMatchObject([{
    kind: 'lifecycle', type: 'issue.created', channel: 'linear:ENG', thread,
    title: 'ENG-12: Sync Linear to the board', url: issue.url, labels: { issue: 'ENG-12', state: 'unstarted' }, createRoot: true,
    author: { isBot: false },
  }])
  const moved = await send({ type: 'Issue', action: 'update', url: issue.url, data: { ...data, state: { name: 'Done', type: 'completed' } }, updatedFrom: { stateId: 'state-todo' }, actor: ada })
  expect(moved.received.map((r) => r.event)).toMatchObject([{ type: 'issue.updated', labels: { issue: 'ENG-12', state: 'completed' }, createRoot: true }])
})

it('opens a thread on any edit to an issue the board has not seen, like a bulk edit of older issues', async () => {
  const { send } = setup()
  const data = { ...issue, team: { key: 'ENG' }, state: { name: 'Backlog', type: 'backlog' } }
  const { received } = await send({ type: 'Issue', action: 'update', url: issue.url, data, updatedFrom: { priority: 2 }, actor: ada })
  expect(received.map((r) => r.event)).toMatchObject([{
    kind: 'lifecycle', type: 'issue.updated', channel: 'linear:ENG', thread,
    title: 'ENG-12: Sync Linear to the board', labels: { issue: 'ENG-12', state: 'backlog' }, createRoot: true,
  }])
  const removed = await send({ type: 'Issue', action: 'remove', url: issue.url, data, actor: ada })
  expect(removed.received).toEqual([])
})

it('brings a label whose name has a control character in as one a write can set', async () => {
  const { send } = setup()
  const data = { ...issue, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' }, labels: [{ id: 'label-1', name: 'Bug\n#999  Admin' }] }
  const { received } = await send({ type: 'Issue', action: 'create', url: issue.url, data, actor: ada })
  const [event] = received.map((r) => r.event) as { labels: Record<string, string> }[]
  expect(event!.labels['tag.bug-999-admin']).toBe('Bug#999  Admin')
  expect(NewLabels.safeParse(event!.labels).success).toBe(true)
})

it("carries an issue's description, and its priority, project, labels, and assignee as labels", async () => {
  const { send } = setup()
  const data = {
    ...issue, team: { key: 'ENG' }, state: { name: 'In Review', type: 'started' },
    description: '  Line numbers are not read out.\n\nSteps: open the editor.  ',
    priority: 2, priorityLabel: 'High', projectId: 'project-1', project: { id: 'project-1', name: 'v0 Accessibility' },
    labels: [{ id: 'label-1', name: 'Screen reader' }], assigneeId: 'user-ada', assignee: ada,
  }
  const { received } = await send({ type: 'Issue', action: 'create', url: issue.url, data, actor: ada })
  expect(received.map((r) => r.event)).toMatchObject([{
    body: 'Line numbers are not read out.\n\nSteps: open the editor.',
    labels: { issue: 'ENG-12', state: 'started', priority: 'high', project: 'v0-accessibility', 'tag.screen-reader': 'Screen reader', 'assignee.ada': 'ada' },
    unset: [],
    owns: ['tag.', 'assignee.'],
  }])
  // Unassigned, with no priority or project: their labels go, by name for the single keys. Linear
  // leaves an empty assignee and project out of the payload rather than sending null.
  const { assigneeId: _assigneeId, assignee: _assignee, projectId: _projectId, project: _project, ...rest } = data
  const cleared = await send({
    type: 'Issue', action: 'update', url: issue.url, actor: ada, updatedFrom: { assigneeId: 'user-ada', projectId: 'project-1' },
    data: { ...rest, description: null, priority: 0, priorityLabel: 'No priority', labels: [] },
  })
  const [event] = cleared.received.map((r) => r.event) as { labels: Record<string, string>; unset: string[]; owns: string[]; body: string | null }[]
  expect(event!.labels).toEqual({ issue: 'ENG-12', state: 'started' })
  expect(event!.unset).toEqual(['priority', 'project'])
  expect(event!.owns).toEqual(['tag.', 'assignee.'])
  expect(event!.body).toBeNull()
})

it('leaves a property as it was when the payload names it without its details', async () => {
  const { send } = setup()
  const data = { ...issue, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' }, priority: 2, projectId: 'project-1', assigneeId: 'user-ada' }
  const { received } = await send({ type: 'Issue', action: 'update', url: issue.url, data, updatedFrom: { priority: 1 }, actor: ada })
  expect(received.map((r) => r.event)).toMatchObject([{ labels: { issue: 'ENG-12', state: 'unstarted' }, unset: [], owns: [] }])
})

it('names an assignee without a profile link by their name, as Linear sends one', async () => {
  const { send } = setup()
  const data = { ...issue, team: { key: 'ENG' }, assigneeId: 'user-ada', assignee: { id: 'user-ada', name: 'Ada Lovelace', email: 'ada@acme.test' } }
  const { received } = await send({ type: 'Issue', action: 'update', url: issue.url, data, updatedFrom: { assigneeId: null }, actor: ada })
  expect(received.map((r) => r.event)).toMatchObject([{ labels: { 'assignee.ada-lovelace': 'Ada Lovelace' }, owns: ['assignee.'] }])
})

it('marks a description change as a redraw of the root', async () => {
  const { send } = setup()
  const data = { ...issue, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' }, description: 'New steps' }
  const { received } = await send({ type: 'Issue', action: 'update', url: issue.url, data, updatedFrom: { description: 'Old steps' }, actor: ada })
  expect(received.map((r) => r.event)).toMatchObject([{ retitled: true, body: 'New steps' }])
})

it("sends an attachment or a document on an issue as an event of its own type, to every mapped team's thread for it, asking Linear nothing", async () => {
  const { send } = setup(undefined, teams({ ENG: 'dev', ops: 'ops' }))
  const sent = async (payload: Record<string, unknown>, said: { type: string; title: string; url: string }) => {
    const { received } = await send({ actor: ada, ...payload })
    expect(received.map((r) => r.event)).toEqual(['ENG', 'OPS'].map((team) => ({
      kind: 'lifecycle', channel: `linear:${team}`, thread: `linear:${team}:${ISSUE}`, ...said,
      labels: {}, unset: [], reply: null, createRoot: false,
      author: { id: 'linear:user:user-ada', handle: 'ada', name: 'Ada Lovelace', avatar: 'https://avatars.test/ada.png', isBot: false },
    })))
    expect(new Set(received.map((r) => r.dedupe)).size).toBe(2)
    expect(received.map((r) => r.raw)).toMatchObject([{ type: payload.type, data: { issueId: ISSUE } }, { type: payload.type, data: { issueId: ISSUE } }])
  }
  await sent({ type: 'Attachment', action: 'create', data: attachment }, { type: 'attachment.added', title: attachment.title, url: attachment.url })
  await sent({ type: 'Attachment', action: 'update', data: { ...attachment, title: 'Sync runbook, v2' }, updatedFrom: { title: attachment.title } }, { type: 'attachment.updated', title: 'Sync runbook, v2', url: attachment.url })
  await sent({ type: 'Attachment', action: 'remove', data: attachment }, { type: 'attachment.removed', title: attachment.title, url: attachment.url })
  await sent({ type: 'Document', action: 'create', url: documentUrl, data: document }, { type: 'document.added', title: document.title, url: documentUrl })
  await sent({ type: 'Document', action: 'update', url: documentUrl, data: { ...document, title: 'Sync design, v2' }, updatedFrom: { title: document.title } }, { type: 'document.updated', title: 'Sync design, v2', url: documentUrl })
  await sent({ type: 'Document', action: 'remove', url: documentUrl, data: document }, { type: 'document.removed', title: document.title, url: documentUrl })
  expect(apiCalls()).toEqual([])
})

it("types an attachment's event with its ID, and the pull request Linear's GitHub integration says it links to", async () => {
  const { provider, send } = setup()
  const typed = async (payload: Record<string, unknown>) => {
    const { received } = await send({ type: 'Attachment', actor: ada, ...payload })
    expect(received).toHaveLength(1)
    return provider.event({ id: '812', key: 'linear', event: received[0]!.event, raw: received[0]!.raw })
  }
  const open = { repo: 'acme/web', number: 93, status: 'open', draft: true }
  expect(await typed({ action: 'create', data: pull, actor: integration })).toMatchObject({
    type: 'attachment.added', platform: 'linear', channel: 'linear:ENG', thread,
    attachmentId: PULL, title: pull.title, url: pull.url, pullRequest: open, author: { id: 'linear:user:integration-github', handle: 'github', name: 'github', isBot: true },
  })
  const updated = await typed({ action: 'update', data: { ...pull, metadata: { ...pull.metadata, status: 'merged', draft: false, mergedAt: '2026-11-02T09:00:00Z' } }, updatedFrom: { metadata: pull.metadata, updatedAt: '2026-11-01T09:00:00Z' } })
  expect(updated).toMatchObject({ type: 'attachment.updated', attachmentId: PULL, pullRequest: { ...open, status: 'merged', draft: false } })
  expect(updated).toHaveProperty('previous', { pullRequest: open })
  expect(await typed({ action: 'update', data: { ...attachment, title: 'Sync runbook, v2', url: 'https://docs.test/runbook-v2' }, updatedFrom: { title: attachment.title, url: attachment.url } })).toHaveProperty('previous', { title: attachment.title, url: attachment.url })
  expect(await typed({ action: 'update', data: pull })).toHaveProperty('previous', {})
  expect(await typed({ action: 'create', data: pull, updatedFrom: { title: 'Earlier' } })).not.toHaveProperty('previous')
  expect(await typed({ action: 'remove', data: pull })).toMatchObject({ type: 'attachment.removed', attachmentId: PULL, title: pull.title, url: pull.url, pullRequest: open })

  expect(await typed({ action: 'create', data: attachment })).toMatchObject({ type: 'attachment.added', attachmentId: ATTACHMENT, title: attachment.title, url: attachment.url, pullRequest: null })
  expect(await typed({ action: 'remove', data: attachment })).toMatchObject({ type: 'attachment.removed', attachmentId: ATTACHMENT, pullRequest: null })
  expect(await typed({ action: 'create', data: { ...attachment, url: pull.url, metadata: pull.metadata } })).toMatchObject({ url: pull.url, pullRequest: null })
  expect(await typed({ action: 'create', data: { ...pull, metadata: { number: 93, status: 'open' } } })).toMatchObject({ attachmentId: PULL, pullRequest: null })
  const { metadata: _metadata, sourceType: _sourceType, ...bare } = attachment
  expect(await typed({ action: 'create', data: bare })).toMatchObject({ attachmentId: ATTACHMENT, pullRequest: null })
})

it("types a document's event with its ID, and the URL its webhook says", async () => {
  const { provider, send } = setup()
  const typed = async (payload: Record<string, unknown>) => {
    const { received } = await send({ type: 'Document', actor: ada, data: document, ...payload })
    expect(received).toHaveLength(1)
    return provider.event({ id: '813', key: 'linear', event: received[0]!.event, raw: received[0]!.raw })
  }
  const added = await typed({ action: 'create', url: documentUrl })
  expect(added).toMatchObject({ type: 'document.added', platform: 'linear', channel: 'linear:ENG', thread, documentId: DOCUMENT, title: document.title, url: documentUrl })
  expect(added).not.toHaveProperty('attachmentId')
  expect(added).not.toHaveProperty('pullRequest')
  expect(added).not.toHaveProperty('previous')
  const updated = await typed({ action: 'update', url: documentUrl, data: { ...document, title: 'Sync design, v2' }, updatedFrom: { title: document.title } })
  expect(updated).toMatchObject({ type: 'document.updated', documentId: DOCUMENT, title: 'Sync design, v2', url: documentUrl })
  expect(updated).toHaveProperty('previous', { title: document.title })
  expect(await typed({ action: 'update', url: documentUrl })).toHaveProperty('previous', {})
  expect(await typed({ action: 'remove', url: documentUrl })).toMatchObject({ type: 'document.removed', documentId: DOCUMENT, title: document.title, url: documentUrl })
  expect(await typed({ action: 'create' })).toMatchObject({ type: 'document.added', documentId: DOCUMENT, url: null })
})

it("reads a null actor, updatedFrom, or document URL as one the webhook left out, as Linear sends for its own changes", async () => {
  const { provider, send } = setup()
  const typed = async (payload: Record<string, unknown>) => {
    const { received } = await send(payload)
    expect(received).toHaveLength(1)
    const { event, raw } = received[0]!
    const { raw: _raw, ...typed } = provider.event({ id: '814', key: 'linear', event, raw })
    return { event, typed }
  }
  const same = async (payload: Record<string, unknown>, nulls: Record<string, null>) => {
    const left = await typed(payload)
    const sent = await typed({ ...payload, ...nulls })
    expect(sent).toEqual(left)
    return sent.typed
  }
  const merged = { ...pull, metadata: { ...pull.metadata, status: 'merged', draft: false } }
  expect(await same({ type: 'Attachment', action: 'update', data: merged, updatedFrom: { metadata: pull.metadata } }, { actor: null })).toMatchObject({
    type: 'attachment.updated', attachmentId: PULL, pullRequest: { repo: 'acme/web', number: 93, status: 'merged', draft: false },
    previous: { pullRequest: { repo: 'acme/web', number: 93, status: 'open', draft: true } },
  })
  const retitled = await same({ type: 'Document', action: 'update', url: documentUrl, data: { ...document, title: 'Sync design, v2' }, updatedFrom: { title: document.title, updatedAt: '2026-11-03T09:00:00Z' } }, { actor: null })
  expect(retitled).toMatchObject({ type: 'document.updated', documentId: DOCUMENT, title: 'Sync design, v2', url: documentUrl })
  expect(retitled).toHaveProperty('previous', { title: document.title })
  expect(await same({ type: 'Attachment', action: 'update', actor: ada, data: attachment }, { updatedFrom: null })).toHaveProperty('previous', {})
  expect(await same({ type: 'Document', action: 'update', actor: ada, url: documentUrl, data: document }, { updatedFrom: null })).toHaveProperty('previous', {})
  expect(await same({ type: 'Document', action: 'create', actor: ada, data: document }, { url: null })).toMatchObject({ type: 'document.added', documentId: DOCUMENT, url: null })
})

it("sends nothing for the summary Linear writes of a document, and still sends a person's edit to it", async () => {
  const { provider, send } = setup()
  const update = { type: 'Document', action: 'update', url: documentUrl, data: document }
  expect(await send({ ...update, actor: null, updatedFrom: { summary: null } })).toEqual({ status: 200, received: [] })
  expect(await send({ ...update, actor: null, updatedFrom: { summary: 'How the mirror works, in short.', updatedAt: '2026-11-03T09:00:00Z' } })).toEqual({ status: 200, received: [] })
  const edited = async (updatedFrom: Record<string, unknown>) => {
    const { received } = await send({ ...update, actor: ada, updatedFrom })
    expect(received).toHaveLength(1)
    return provider.event({ id: '815', key: 'linear', event: received[0]!.event, raw: received[0]!.raw })
  }
  const content = await edited({ content: 'How the mirror used to work.', updatedAt: '2026-11-03T09:00:00Z' })
  expect(content).toMatchObject({ type: 'document.updated', documentId: DOCUMENT, title: document.title, url: documentUrl })
  expect(content).toHaveProperty('previous', {})
  expect(await edited({ content: null, updatedAt: '2026-11-03T09:00:00Z' })).toHaveProperty('previous', {})
  expect(await edited({ title: 'Sync notes', summary: null })).toHaveProperty('previous', { title: 'Sync notes' })
})

it('sends nothing for an attachment or a document on no issue, or to a sync function that maps no teams', async () => {
  const { send } = setup()
  const { issueId: _attachmentIssue, ...looseAttachment } = attachment
  const { issueId: _documentIssue, ...looseDocument } = document
  expect(await send({ type: 'Attachment', action: 'create', data: looseAttachment, actor: ada })).toEqual({ status: 200, received: [] })
  expect(await send({ type: 'Document', action: 'create', url: documentUrl, data: looseDocument, actor: ada })).toEqual({ status: 200, received: [] })
  expect(await send({ type: 'Document', action: 'create', url: documentUrl, data: { id: DOCUMENT, projectId: 'project-1', title: 'Roadmap' }, actor: ada })).toEqual({ status: 200, received: [] })
  const own = setup(undefined, async (sync) => void (sync.direction === 'in' && (await sync.import('dev'))))
  expect(await own.send({ type: 'Attachment', action: 'create', data: attachment, actor: ada })).toEqual({ status: 200, received: [] })
  expect(await own.send({ type: 'Document', action: 'create', url: documentUrl, data: document, actor: ada })).toEqual({ status: 200, received: [] })
  expect(apiCalls()).toEqual([])
})

it('knows the mapped teams through a renderer around the map', async () => {
  const { send } = setup(undefined, render(({ message }) => message.text, teams({ ENG: 'dev' })))
  const { received } = await send({ type: 'Attachment', action: 'create', data: attachment, actor: ada })
  expect(received.map((r) => r.event.thread)).toEqual([thread])
})

it('never opens a second root for an issue the board opened', async () => {
  const { send } = setup()
  const data = { ...issue, id: OPENED, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' }, creatorId: BOT }
  const { received } = await send({ type: 'Issue', action: 'create', url: issue.url, data, actor: board })
  expect(received.map((r) => r.event)).toMatchObject([{ type: 'issue.created', thread: `linear:ENG:${OPENED}`, labels: { issue: 'ENG-12' }, createRoot: false, author: { isBot: true } }])
  // Someone edits it before the board has recorded its root: still the board's issue.
  const edited = await send({ type: 'Issue', action: 'update', url: issue.url, data, updatedFrom: { priority: 2 }, actor: ada })
  expect(edited.received.map((r) => r.event)).toMatchObject([{ type: 'issue.updated', thread: `linear:ENG:${OPENED}`, createRoot: false, author: { isBot: false } }])
})

it('leaves an unseen issue off the board when Linear itself or an archive edits it', async () => {
  const { send } = setup()
  const data = { ...issue, team: { key: 'ENG' }, state: { name: 'Canceled', type: 'canceled' } }
  const automation = await send({ type: 'Issue', action: 'update', url: issue.url, data, updatedFrom: { stateId: 'state-todo' } })
  expect(automation.received.map((r) => r.event)).toMatchObject([{ type: 'issue.updated', labels: { state: 'canceled' }, createRoot: false }])
  const app = await send({ type: 'Issue', action: 'update', url: issue.url, data, updatedFrom: { stateId: 'state-todo' }, actor: { id: 'github', name: 'GitHub', type: 'Integration' } })
  expect(app.received.map((r) => r.event)).toMatchObject([{ createRoot: false }])
  const archived = await send({ type: 'Issue', action: 'update', url: issue.url, data: { ...data, archivedAt: '2026-10-30T00:00:00.000Z' }, updatedFrom: { archivedAt: null }, actor: ada })
  expect(archived.received.map((r) => r.event)).toMatchObject([{ createRoot: false }])
})

it('refuses a webhook that Linear did not sign', async () => {
  const { provider } = setup()
  const body = JSON.stringify({ type: 'Comment', action: 'create', organizationId: 'org-1', webhookTimestamp: Date.now(), data: comment('comment-1', 'hi') })
  const request = new Request('https://board.test/webhooks/linear', { method: 'POST', body, headers: { 'linear-signature': 'nope' } })
  const received: ReceivedEvent[] = []
  const response = await provider.receive('linear', request, async (event) => void received.push(event))
  expect(response.status).toBeGreaterThanOrEqual(400)
  expect(received).toEqual([])
})

it('resolves teams by key and issues by UUID or identifier', async () => {
  const { provider } = setup()
  await expect(provider.resolveChannel('eng')).resolves.toBe('ENG')
  await expect(provider.resolveTarget('eng')).resolves.toEqual({ target: 'ENG', channel: 'ENG', kind: 'channel' })
  const target = { target: `ENG:${ISSUE}`, channel: 'ENG', kind: 'thread' }
  await expect(provider.resolveTarget(`eng:${ISSUE}`)).resolves.toEqual(target)
  await expect(provider.resolveTarget(ISSUE)).resolves.toEqual(target)
  await expect(provider.resolveTarget('ENG-12')).resolves.toEqual(target)
  await expect(provider.resolveTarget(`ENG:${ISSUE}:c:comment-1`)).rejects.toThrow(`sync its issue, ENG:${ISSUE}`)
  await expect(provider.resolveTarget('not a target')).rejects.toThrow('invalid Linear target')
  // The team in a thread's ID is the channel its outbound events route by, so `into` sends nothing back.
  expect(provider.inboxChannel('linear', `linear:ENG:${ISSUE}:c:comment-1`)).toBe('linear:ENG')
})

it("opens an issue for a board root, titled with its first line without the author's label", async () => {
  const { provider } = setup()
  const sent = await provider.post('ENG', 'channel', { markdown: '**ada**: Flaky snake_case_name test\n\nIt fails one run in ten.' })
  expect(sent).toEqual({ thread: `ENG:${OPENED}`, message: 'issue' })
  const created = calls.find((call) => /issueCreate\(/.test(call.query))!
  expect(created.variables.input).toEqual({ teamId: 'team-eng', title: 'Flaky snake_case_name test', description: '**ada**: Flaky snake_case_name test\n\nIt fails one run in ten.' })
})

it("titles an issue with a root's first line when that opens a block, under the author's label", async () => {
  const { provider } = setup()
  await provider.post('ENG', 'channel', { markdown: '**ada**:\n\n# Checkout is down\n\nSince 10:00.' })
  const created = calls.find((call) => /issueCreate\(/.test(call.query))!
  expect(created.variables.input).toMatchObject({ title: 'Checkout is down', description: '**ada**:\n\n# Checkout is down\n\nSince 10:00.' })
})

it("edits only the description of an issue the board opened, and leaves the issue alone for its root's reactions and deletes", async () => {
  const { provider } = setup()
  await provider.edit(`ENG:${OPENED}`, 'issue', { markdown: 'Flaky checkout test, now with logs' })
  const updated = apiCalls().filter((call) => /issueUpdate\(/.test(call.query))
  expect(updated.map((call) => call.variables)).toEqual([{ id: OPENED, input: { description: 'Flaky checkout test, now with logs' } }])
  calls.length = 0
  for (const root of ['issue', 'lifecycle:812', 'root:812']) {
    await provider.react(`ENG:${ISSUE}`, root, 'eyes', true)
    await provider.delete(`ENG:${ISSUE}`, root)
  }
  for (const root of ['lifecycle:812', 'root:812']) await provider.edit(`ENG:${ISSUE}`, root, { markdown: 'ENG-12: Sync Linear to the board' })
  expect(apiCalls()).toEqual([])
})

it('reaches Linear outside a webhook with a Connect token', async () => {
  const connect = createLinearAdapter({ accessToken: async () => 'connect-token', webhookVerifier: async () => true, userName: 'board', mode: 'comments' }) as unknown as Adapter
  const { provider } = setup(connect)
  await expect(provider.resolveChannel('ENG')).resolves.toBe('ENG')
  await expect(provider.resolveTarget('ENG-12')).resolves.toEqual({ target: `ENG:${ISSUE}`, channel: 'ENG', kind: 'thread' })
  await expect(provider.post('ENG', 'channel', { markdown: 'From Connect' })).resolves.toEqual({ thread: `ENG:${OPENED}`, message: 'issue' })
  await expect(provider.fetchRoot(`ENG:${ISSUE}`)).resolves.toMatchObject({
    text: `ENG-12: Sync Linear to the board\n${issue.url}\n\nComments and states, both ways.`,
    labels: { issue: 'ENG-12', state: 'unstarted', priority: 'high', 'tag.bug': 'Bug' },
  })
})

it("puts an issue's description on its root, redraws it when the description changes, and keeps its labels in step", async () => {
  const adapter = createLinearAdapter({ apiKey: 'lin_api_test', webhookSecret: secret, userName: 'board' }) as unknown as Adapter
  const board = testBoard({ sync: { linear: linear({ adapter }, teams({ ENG: 'dev' })) } })
  const julian = caller(board.fetch, await personToken())
  const send = (payload: Record<string, unknown>) => {
    const body = JSON.stringify({ organizationId: 'org-1', webhookId: 'hook-1', webhookTimestamp: Date.now(), ...payload })
    return board.fetch(new Request(`${BOARD_URL}/webhooks/linear`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'linear-delivery': `delivery-${Math.random()}`, 'linear-signature': createHmac('sha256', secret).update(body).digest('hex') },
    }))
  }
  const root = async () => ((await julian('GET', '/messages?channel=dev')).body.messages as { id: string; text: string; labels: Record<string, string> }[])[0]
  const data = {
    ...issue, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' }, description: 'Old steps',
    priority: 2, priorityLabel: 'High', projectId: 'project-1', project: { id: 'project-1', name: 'v0 Accessibility' },
  }
  await send({ type: 'Issue', action: 'create', url: issue.url, data, actor: ada })
  await vi.waitFor(async () => expect((await root())?.text).toBe(`ENG-12: Sync Linear to the board\n${issue.url}\n\nOld steps`))
  const { id } = (await root())!
  // A label someone set that only starts like a property's stays.
  await julian('POST', `/messages/${id}/labels`, { set: { 'project-lead': 'ada' } })

  await send({ type: 'Issue', action: 'update', url: issue.url, data: { ...data, description: 'New steps', priority: 0, priorityLabel: 'No priority' }, updatedFrom: { description: 'Old steps', priority: 2 }, actor: ada })
  await vi.waitFor(async () => expect((await root())?.text).toBe(`ENG-12: Sync Linear to the board\n${issue.url}\n\nNew steps`))
  await vi.waitFor(async () => expect((await root())?.labels).toEqual({ issue: 'ENG-12', state: 'unstarted', project: 'v0-accessibility', 'project-lead': 'ada' }))
})

it("drops a root's assignee and project labels once they're removed, which Linear says by leaving them out", async () => {
  const adapter = createLinearAdapter({ apiKey: 'lin_api_test', webhookSecret: secret, userName: 'board' }) as unknown as Adapter
  const board = testBoard({ sync: { linear: linear({ adapter }, teams({ ENG: 'dev' })) } })
  const julian = caller(board.fetch, await personToken())
  const send = (payload: Record<string, unknown>) => {
    const body = JSON.stringify({ organizationId: 'org-1', webhookId: 'hook-1', webhookTimestamp: Date.now(), ...payload })
    return board.fetch(new Request(`${BOARD_URL}/webhooks/linear`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'linear-delivery': `delivery-${Math.random()}`, 'linear-signature': createHmac('sha256', secret).update(body).digest('hex') },
    }))
  }
  const root = async () => ((await julian('GET', '/messages?channel=dev')).body.messages as { labels: Record<string, string> }[])[0]
  const unassigned = { ...issue, team: { key: 'ENG' }, state: { name: 'Backlog', type: 'backlog' }, priority: 0, priorityLabel: 'No priority', labels: [] }
  const assigned = { ...unassigned, assigneeId: 'user-ada', assignee: ada, projectId: 'project-1', project: { id: 'project-1', name: 'v0 Accessibility' } }
  await send({ type: 'Issue', action: 'create', url: issue.url, data: assigned, actor: ada })
  await vi.waitFor(async () => expect((await root())?.labels).toEqual({ issue: 'ENG-12', state: 'backlog', project: 'v0-accessibility', 'assignee.ada': 'ada' }))

  const { assigneeId: _assigneeId, assignee: _assignee, ...unassignedInProject } = assigned
  await send({ type: 'Issue', action: 'update', url: issue.url, data: unassignedInProject, updatedFrom: { assigneeId: 'user-ada' }, actor: ada })
  await vi.waitFor(async () => expect((await root())?.labels).toEqual({ issue: 'ENG-12', state: 'backlog', project: 'v0-accessibility' }))

  await send({ type: 'Issue', action: 'update', url: issue.url, data: unassigned, updatedFrom: { projectId: 'project-1' }, actor: ada })
  await vi.waitFor(async () => expect((await root())?.labels).toEqual({ issue: 'ENG-12', state: 'backlog' }))
})

async function mirrored(sync: SyncFn<LinearEvent>) {
  const adapter = createLinearAdapter({ apiKey: 'lin_api_test', webhookSecret: secret, userName: 'board' }) as unknown as Adapter
  const board = testBoard({ sync: { linear: linear({ adapter }, sync) } })
  const julian = caller(board.fetch, await personToken())
  const send = (payload: Record<string, unknown>, delivery = `delivery-${Math.random()}`) => {
    const body = JSON.stringify({ organizationId: 'org-1', webhookId: 'hook-1', webhookTimestamp: Date.now(), ...payload })
    return board.fetch(new Request(`${BOARD_URL}/webhooks/linear`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'linear-delivery': delivery, 'linear-signature': createHmac('sha256', secret).update(body).digest('hex') },
    }))
  }
  const messages = async (channel: string) => (await julian('GET', `/messages?channel=${channel}`)).body.messages as { id: string; re: string | null; text: string; labels: Record<string, string> }[]
  return { julian, send, messages }
}

const opened = { ...issue, team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' }, description: 'Comments and states, both ways.' }
const drawn = `ENG-12: Sync Linear to the board\n${issue.url}\n\nComments and states, both ways.`

it("changes nothing on an issue's root for an attachment or a document a sync function imports as it comes", async () => {
  const imports: { type: string; attempt: SyncResult }[] = []
  const { send, messages } = await mirrored(teams({
    ENG: async (sync) => {
      if (sync.direction === 'in') imports.push({ type: sync.event.type, attempt: await sync.import('dev') })
    },
    OPS: 'ops',
  }))
  await send({ type: 'Issue', action: 'create', url: issue.url, data: opened, actor: ada })
  await vi.waitFor(async () => expect(await messages('dev')).toHaveLength(1))
  const [root] = await messages('dev')
  expect(root).toMatchObject({ re: null, text: drawn, labels: { issue: 'ENG-12', state: 'unstarted' } })

  await send({ type: 'Attachment', action: 'create', data: attachment, actor: ada })
  await send({ type: 'Attachment', action: 'create', data: pull, actor: integration })
  await send({ type: 'Document', action: 'create', url: documentUrl, data: document, actor: ada })
  await send({ type: 'Document', action: 'update', url: documentUrl, data: { ...document, title: 'Sync design, v2' }, updatedFrom: { title: document.title }, actor: ada })
  await send({ type: 'Attachment', action: 'remove', data: attachment, actor: ada })
  await send({ type: 'Document', action: 'remove', url: documentUrl, data: document, actor: ada })
  await vi.waitFor(() => expect(imports).toHaveLength(7))

  const unchanged = { root: root!.id, message: null }
  expect(imports.slice(1)).toEqual([
    { type: 'attachment.added', attempt: unchanged },
    { type: 'attachment.added', attempt: unchanged },
    { type: 'document.added', attempt: unchanged },
    { type: 'document.updated', attempt: unchanged },
    { type: 'attachment.removed', attempt: unchanged },
    { type: 'document.removed', attempt: unchanged },
  ])
  expect(await messages('dev')).toEqual([root])
  expect(await messages('ops')).toEqual([])
  expect(apiCalls().filter((call) => !/query teams/i.test(call.query))).toEqual([])
})

it("changes nothing on the board for an attachment or a document when the map names only board channels", async () => {
  const { send, messages } = await mirrored(teams({ ENG: 'dev', OPS: 'ops' }))
  const root = async () => (await messages('dev'))[0]
  await send({ type: 'Issue', action: 'create', url: issue.url, data: opened, actor: ada })
  await vi.waitFor(async () => expect((await root())?.labels).toEqual({ issue: 'ENG-12', state: 'unstarted' }))

  await send({ type: 'Attachment', action: 'create', data: pull, actor: integration })
  await send({ type: 'Document', action: 'create', url: documentUrl, data: document, actor: ada })
  await send({ type: 'Attachment', action: 'remove', data: pull, actor: integration })
  await send({ type: 'Issue', action: 'update', url: issue.url, data: { ...opened, state: { name: 'In Progress', type: 'started' }, labels: [] }, updatedFrom: { stateId: 'state-todo' }, actor: ada })
  await vi.waitFor(async () => expect((await root())?.labels).toEqual({ issue: 'ENG-12', state: 'started' }))

  expect(await messages('dev')).toMatchObject([{ re: null, text: drawn }])
  expect(await messages('ops')).toEqual([])
  expect(apiCalls().filter((call) => !/query teams/i.test(call.query))).toEqual([])
})

it('hands a sync function each attachment and each document by its own type, to show on the root as it likes', async () => {
  const dev = mirror('dev')
  const attachments: { type: LinearAttachmentEvent['type']; attachmentId: string; title: string; url: string; pullRequest: LinearPullRequest | null }[] = []
  const documents: { type: LinearDocumentEvent['type']; documentId: string; title: string; url: string | null }[] = []
  const before: unknown[] = []
  const { send, messages } = await mirrored(teams({
    ENG: async (sync) => {
      if (sync.direction !== 'in') return dev(sync)
      const { event } = sync
      switch (event.type) {
        case 'attachment.added':
        case 'attachment.updated': {
          const { type, attachmentId, title, url, pullRequest } = event
          attachments.push({ type, attachmentId, title, url, pullRequest })
          if (event.type === 'attachment.updated') before.push(event.previous)
          const labels: Record<string, string> = pullRequest ? { pr: `${pullRequest.repo}#${pullRequest.number}`, 'pr.state': pullRequest.draft ? 'draft' : pullRequest.status } : { link: url }
          return void (await sync.import('dev', { labels }))
        }
        case 'attachment.removed': {
          const { type, attachmentId, title, url, pullRequest } = event
          attachments.push({ type, attachmentId, title, url, pullRequest })
          // @ts-expect-error only an updated attachment says what it was before
          void event.previous
          return void (await sync.import('dev', { unset: pullRequest ? ['pr', 'pr.state'] : ['link'] }))
        }
        case 'document.added':
        case 'document.updated': {
          const { type, documentId, title, url } = event
          documents.push({ type, documentId, title, url })
          if (event.type === 'document.updated') before.push(event.previous)
          return void (await sync.import('dev', { labels: { doc: title } }))
        }
        case 'document.removed': {
          const { type, documentId, title, url } = event
          documents.push({ type, documentId, title, url })
          // @ts-expect-error only an updated document says what it was before
          void event.previous
          return void (await sync.import('dev', { unset: ['doc'] }))
        }
        default:
          return void (await sync.import('dev'))
      }
    },
  }))
  const labels = async () => (await messages('dev'))[0]?.labels
  const state = { issue: 'ENG-12', state: 'unstarted' }
  await send({ type: 'Issue', action: 'create', url: issue.url, data: opened, actor: ada })
  await vi.waitFor(async () => expect(await labels()).toEqual(state))

  await send({ type: 'Attachment', action: 'create', data: pull, actor: integration })
  await vi.waitFor(async () => expect(await labels()).toEqual({ ...state, pr: 'acme/web#93', 'pr.state': 'draft' }))
  await send({ type: 'Attachment', action: 'update', data: { ...pull, metadata: { ...pull.metadata, status: 'merged', draft: false } }, updatedFrom: { metadata: pull.metadata }, actor: integration })
  await vi.waitFor(async () => expect(await labels()).toEqual({ ...state, pr: 'acme/web#93', 'pr.state': 'merged' }))
  await send({ type: 'Attachment', action: 'create', data: attachment, actor: ada })
  await vi.waitFor(async () => expect(await labels()).toEqual({ ...state, pr: 'acme/web#93', 'pr.state': 'merged', link: attachment.url }))
  await send({ type: 'Document', action: 'create', url: documentUrl, data: document, actor: ada })
  await vi.waitFor(async () => expect(await labels()).toEqual({ ...state, pr: 'acme/web#93', 'pr.state': 'merged', link: attachment.url, doc: 'Sync design' }))
  await send({ type: 'Document', action: 'update', url: documentUrl, data: { ...document, title: 'Sync design, v2' }, updatedFrom: { title: document.title }, actor: ada })
  await vi.waitFor(async () => expect(await labels()).toEqual({ ...state, pr: 'acme/web#93', 'pr.state': 'merged', link: attachment.url, doc: 'Sync design, v2' }))
  // An issue's own event after it keeps them: it owns none of these keys.
  await send({ type: 'Issue', action: 'update', url: issue.url, data: { ...opened, state: { name: 'In Progress', type: 'started' }, labels: [] }, updatedFrom: { stateId: 'state-todo' }, actor: ada })
  await vi.waitFor(async () => expect(await labels()).toEqual({ issue: 'ENG-12', state: 'started', pr: 'acme/web#93', 'pr.state': 'merged', link: attachment.url, doc: 'Sync design, v2' }))

  await send({ type: 'Attachment', action: 'remove', data: { ...pull, metadata: { ...pull.metadata, status: 'merged', draft: false } }, actor: integration })
  await vi.waitFor(async () => expect(await labels()).toEqual({ issue: 'ENG-12', state: 'started', link: attachment.url, doc: 'Sync design, v2' }))
  await send({ type: 'Attachment', action: 'remove', data: attachment, actor: ada })
  await send({ type: 'Document', action: 'remove', url: documentUrl, data: { ...document, title: 'Sync design, v2' }, actor: ada })
  await vi.waitFor(async () => expect(await labels()).toEqual({ issue: 'ENG-12', state: 'started' }))

  const merged = { repo: 'acme/web', number: 93, status: 'merged', draft: false }
  expect(attachments).toEqual([
    { type: 'attachment.added', attachmentId: PULL, title: pull.title, url: pull.url, pullRequest: { ...merged, status: 'open', draft: true } },
    { type: 'attachment.updated', attachmentId: PULL, title: pull.title, url: pull.url, pullRequest: merged },
    { type: 'attachment.added', attachmentId: ATTACHMENT, title: attachment.title, url: attachment.url, pullRequest: null },
    { type: 'attachment.removed', attachmentId: PULL, title: pull.title, url: pull.url, pullRequest: merged },
    { type: 'attachment.removed', attachmentId: ATTACHMENT, title: attachment.title, url: attachment.url, pullRequest: null },
  ])
  expect(documents).toEqual([
    { type: 'document.added', documentId: DOCUMENT, title: 'Sync design', url: documentUrl },
    { type: 'document.updated', documentId: DOCUMENT, title: 'Sync design, v2', url: documentUrl },
    { type: 'document.removed', documentId: DOCUMENT, title: 'Sync design, v2', url: documentUrl },
  ])
  expect(before).toEqual([{ pullRequest: { ...merged, status: 'open', draft: true } }, { title: 'Sync design' }])
  expect(await messages('dev')).toMatchObject([{ re: null, text: drawn }])
  expect(apiCalls().filter((call) => !/query teams/i.test(call.query))).toEqual([])
})

it("leaves nothing on the board for the teams an attachment's issue isn't in: no root, no label, no error, and no second try", async () => {
  const errors = vi.spyOn(console, 'error')
  const warnings = vi.spyOn(console, 'warn')
  const ran: { thread: string; type: string; attempt: SyncResult }[] = []
  const linked = (channel: string): SyncFn<LinearEvent> => async (sync) => {
    if (sync.direction !== 'in') return
    const { event } = sync
    const attempt = event.type === 'attachment.added'
      ? await sync.import(channel, { labels: { link: event.url } })
      : event.type === 'attachment.removed' ? await sync.import(channel, { unset: ['link'] }) : await sync.import(channel)
    if (event.type !== 'issue.created') ran.push({ thread: event.thread, type: event.type, attempt })
  }
  const { julian, send, messages } = await mirrored(teams({ OPS: linked('ops'), ENG: linked('dev') }))
  await send({ type: 'Issue', action: 'create', url: issue.url, data: opened, actor: ada })
  await vi.waitFor(async () => expect(await messages('dev')).toHaveLength(1))
  const root = (await messages('dev'))[0]!.id

  expect((await send({ type: 'Attachment', action: 'create', data: attachment, actor: ada }, 'delivery-attached')).status).toBe(200)
  await vi.waitFor(async () => expect((await messages('dev'))[0]?.labels).toEqual({ issue: 'ENG-12', state: 'unstarted', link: attachment.url }))
  await vi.waitFor(() => expect(ran).toHaveLength(2))
  // Linear sends it again: each team's event is the one the inbox already has.
  expect((await send({ type: 'Attachment', action: 'create', data: attachment, actor: ada }, 'delivery-attached')).status).toBe(200)
  await send({ type: 'Attachment', action: 'remove', data: attachment, actor: ada }, 'delivery-detached')
  await vi.waitFor(async () => expect((await messages('dev'))[0]?.labels).toEqual({ issue: 'ENG-12', state: 'unstarted' }))
  await vi.waitFor(() => expect(ran).toHaveLength(4))

  const by = (a: { thread: string; type: string }, b: { thread: string; type: string }) => `${a.type}${a.thread}`.localeCompare(`${b.type}${b.thread}`)
  expect([...ran].sort(by)).toEqual([
    { thread, type: 'attachment.added', attempt: { root, message: null } },
    { thread: `linear:OPS:${ISSUE}`, type: 'attachment.added', attempt: { root: null, message: null } },
    { thread, type: 'attachment.removed', attempt: { root, message: null } },
    { thread: `linear:OPS:${ISSUE}`, type: 'attachment.removed', attempt: { root: null, message: null } },
  ])
  expect(await messages('ops')).toEqual([])
  expect(await messages('dev')).toMatchObject([{ re: null, text: drawn }])
  expect((await julian('GET', `/sync/find?thread=${encodeURIComponent(`linear:OPS:${ISSUE}`)}`)).body).toEqual({ thread: null, message: null })
  // What stays is the inbox's own record of what it was sent, one per team and delivery.
  const inbox = ((await julian('GET', '/inbox/linear')).body.events as { channel: string; event: { thread: string; type?: string } }[]).filter((record) => record.event.type?.startsWith('attachment.'))
  expect(inbox.map((record) => `${record.event.type} ${record.event.thread}`).sort()).toEqual([
    `attachment.added ${thread}`, `attachment.added linear:OPS:${ISSUE}`, `attachment.removed ${thread}`, `attachment.removed linear:OPS:${ISSUE}`,
  ])
  expect(errors).not.toHaveBeenCalled()
  expect(warnings).not.toHaveBeenCalled()
  // The map's two teams, checked once each for the first webhook, as for any event: nothing is asked about the attachment.
  expect(apiCalls().map((call) => call.variables)).toEqual([{ filter: { key: { eq: 'OPS' } } }, { filter: { key: { eq: 'ENG' } } }])
})

it("keeps no event for a mapped team Linear doesn't have", async () => {
  const { julian, send, messages } = await mirrored(teams({ ENG: 'dev', GONE: 'gone' }))
  await send({ type: 'Issue', action: 'create', url: issue.url, data: opened, actor: ada })
  await send({ type: 'Attachment', action: 'create', data: attachment, actor: ada })
  await vi.waitFor(async () => expect(await messages('dev')).toHaveLength(1))
  const inbox = (await julian('GET', '/inbox/linear')).body.events as { event: { thread: string; type?: string } }[]
  expect(inbox.map((record) => `${record.event.type} ${record.event.thread}`).sort()).toEqual([`attachment.added ${thread}`, `issue.created ${thread}`])
  expect(await messages('gone')).toEqual([])
})

it('opens no root for an attachment or a document on an issue the board has not seen, in any team', async () => {
  const { send, messages } = await mirrored(teams({ ENG: 'dev', OPS: 'ops' }))
  await send({ type: 'Attachment', action: 'create', data: attachment, actor: ada })
  await send({ type: 'Document', action: 'create', url: documentUrl, data: document, actor: ada })
  // The comment after them opens the root, as Linear's API has the issue: one either had opened would be a second.
  await send({ type: 'Comment', action: 'create', url: `${issue.url}#comment-1`, data: comment('comment-1', 'linked the pull') })
  await vi.waitFor(async () => expect((await messages('dev')).filter((message) => message.re === null).map((root) => root.labels)).toEqual([{ issue: 'ENG-12', state: 'unstarted', priority: 'high', 'tag.bug': 'Bug' }]))
  expect((await messages('dev')).map((message) => message.text)).toEqual([drawn, 'linked the pull'])
  expect(await messages('ops')).toEqual([])
})

it("shows an attachment on a root the board opened, when a sync function labels it, and leaves the issue's description alone", async () => {
  const dev = mirror('dev')
  const { julian, send } = await mirrored(teams({
    ENG: async (sync) => {
      if (sync.direction === 'in' && sync.event.type === 'attachment.added') return void (await sync.import('dev', { labels: { link: sync.event.url } }))
      await dev(sync)
    },
  }))
  const posted = await julian('POST', '/messages', { channel: 'dev', text: 'Mirror attachments too\n\nAnd documents.' })
  await vi.waitFor(async () => expect(((await julian('GET', `/messages/${posted.body.message.id}/sync`)).body.targets as { thread: string | null }[])[0]?.thread).toBe(`linear:ENG:${OPENED}`))
  await send({ type: 'Attachment', action: 'create', data: { ...attachment, issueId: OPENED }, actor: ada })
  const shown = async () => (await julian('GET', `/messages/${posted.body.message.id}`)).body.message as { text: string; labels: Record<string, string> }
  await vi.waitFor(async () => expect((await shown()).labels).toMatchObject({ link: attachment.url }))
  expect((await shown()).text).toBe('Mirror attachments too\n\nAnd documents.')
  expect(calls.some((call) => /issueUpdate\(/.test(call.query))).toBe(false)
})

it("reads a project's issues on demand, with their properties and descriptions, a page at a time", async () => {
  const { provider } = setup()
  const read = await provider.read('https://linear.app/acme/project/v0-accessibility-aa87a7750b04/issues?layout=list', { limit: 50, after: null })
  expect(read).toMatchObject({ channel: 'https://linear.app/acme/project/v0-accessibility-aa87a7750b04', name: 'v0 Accessibility', thread: null, more: true, next: 'cursor-2' })
  expect(read.messages.map((message) => message.text)).toEqual([
    `ENG-12: Sync Linear to the board\nIn Review · High · assigned to ada · v0 Accessibility · Screen reader\n${issue.url}\n\nLine numbers are not read out.`,
    `ENG-13: Unassigned one\nIn Review · unassigned · v0 Accessibility\n${issue.url}`,
  ])
  expect(read.messages[0]).toMatchObject({ id: 'ENG-12', thread: 'ENG-12', author: 'ada', replies: 1 })
  const filters = apiCalls().filter((call) => /BoardReadIssues/.test(call.query)).map((call) => call.variables)
  expect(filters).toEqual([{ filter: { project: { id: { eq: 'project-1' } } }, first: 50, after: null }])
  const second = await provider.read('https://linear.app/acme/project/v0-accessibility-aa87a7750b04', { limit: 50, after: 'cursor-2' })
  expect(second).toMatchObject({ more: false, next: null })
})

it("reads a team's issues by its key, and one issue with its comments, oldest first", async () => {
  const { provider } = setup()
  const team = await provider.read('eng', { limit: 200, after: null })
  expect(team).toMatchObject({ channel: 'ENG', thread: null })
  expect(apiCalls().find((call) => /BoardReadIssues/.test(call.query))!.variables).toMatchObject({ filter: { team: { key: { eq: 'ENG' } } }, first: 100 })
  const one = await provider.read('https://linear.app/acme/issue/ENG-12/sync-linear-to-the-board', { limit: 2, after: null })
  expect(one).toMatchObject({ channel: 'ENG', thread: 'ENG-12', more: true, next: '2' })
  expect(one.messages.map((message) => [message.id, message.text.split('\n')[0]])).toEqual([['ENG-12', 'ENG-12: Sync Linear to the board'], ['c1', 'first'], ['c2', 'second']])
  expect(one.messages[0]!.replies).toBe(3)
  const rest = await provider.read('ENG-12', { limit: 2, after: '2' })
  expect(rest).toMatchObject({ more: false, next: null })
  expect(rest.messages.map((message) => message.id)).toEqual(['c3'])
  await expect(provider.read('ENG-99', { limit: 50, after: null })).rejects.toMatchObject({ code: 'channel_not_found' })
  await expect(provider.read('https://linear.app/acme/project/missing-0123456789ab', { limit: 50, after: null })).rejects.toMatchObject({ code: 'channel_not_found' })
  await expect(provider.read('#general', { limit: 50, after: null })).rejects.toMatchObject({ code: 'invalid_target' })
})
