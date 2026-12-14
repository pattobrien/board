// What Linear's webhooks are on the board, read from the webhook alone: no adapter, no token, and
// nothing asked of Linear. `linear()` reads an issue's own events with it, and `linearEvents` is
// the whole of it for `connector()`.
import { slug, tagOf } from './tags.ts'
import type { ExternalAuthor, ExternalEvent } from '../contract/external.ts'
import { z } from 'zod'
import type { ConnectDelivery } from './connect.ts'

export type User = { id?: string; name?: string; displayName?: string; url?: string; avatarUrl?: string | null; type?: string; service?: string }

/** A person's handle, the end of their profile URL (`…/profiles/ada`), as the adapter reads it. */
export const handleOf = (user: User | undefined) => /\/profiles\/([^/?#]+)/.exec(user?.url ?? '')?.[1] ?? user?.displayName ?? user?.name

export const author = (user: User | undefined, isBot: boolean): ExternalAuthor => ({
  id: `linear:user:${user?.id ?? 'unknown'}`,
  handle: handleOf(user) ?? user?.service ?? 'unknown',
  name: user?.name ?? user?.displayName ?? user?.service ?? 'unknown',
  avatar: user?.avatarUrl ?? null,
  // A webhook's actor is a person (`user`) or an app (`OauthClient`, `Integration`).
  isBot: isBot || (user?.type !== undefined && user.type !== 'user'),
})

/** `ENG` from `ENG-123`, or from a Linear URL that names an issue (`…/issue/ENG-123/…`). */
export const teamOf = (identifierOrUrl: string | undefined | null) => /(?:^|\/issue\/)([A-Z0-9_]+)-\d+/i.exec(identifierOrUrl ?? '')?.[1]?.toUpperCase() ?? null

export type IssueData = {
  id: string; identifier: string; title: string; url?: string; description?: string | null
  team?: { key?: string }; state?: { name?: string; type?: string }
  creatorId?: string | null; archivedAt?: string | null
  priority?: number; priorityLabel?: string
  assigneeId?: string | null; assignee?: User | null
  labels?: { name?: string }[]
  projectId?: string | null; project?: { name?: string } | null
}
export type IssuePayload = {
  type: 'Issue'; action: string; url?: string; data: IssueData
  updatedFrom?: { stateId?: unknown; title?: unknown; description?: unknown }; actor?: User; webhookId?: string; webhookTimestamp?: number
}

/** An issue's description, or null when it has none. */
export const bodyOf = (description: string | null | undefined) => description?.trim() || null

/**
 * An issue's properties as board labels: `priority=high`, `project=v0-accessibility`, a label per
 * Linear label (`tag.bug`), and its assignee (`assignee.ada`). Only what the payload says: a
 * property it carries empty is unset, and one it names without its details is left as it was.
 * Linear leaves an empty assignee or project out of the payload rather than sending `null`, so
 * either one missing, with no ID either, is empty.
 * `priority` and `project` are single keys, so they're unset by name; `tag.` and `assignee.` are
 * prefixes the mirror owns, so a key under them that Linear doesn't have goes.
 */
export function propertiesOf(data: IssueData): { labels: Record<string, string>; unset: string[]; owns: string[] } {
  const labels: Record<string, string> = {}
  const unset: string[] = []
  const owns: string[] = []
  if (data.priority === 0 || data.priorityLabel === 'No priority') unset.push('priority')
  else if (data.priorityLabel && slug(data.priorityLabel)) labels.priority = slug(data.priorityLabel).slice(0, 256)
  if (data.project?.name && slug(data.project.name)) labels.project = slug(data.project.name).slice(0, 256)
  else if (!data.project && !data.projectId) unset.push('project')
  if (Array.isArray(data.labels)) {
    owns.push('tag.')
    for (const label of data.labels) {
      const tag = tagOf('tag', label.name)
      if (tag) labels[tag[0]] = tag[1]
    }
  }
  if (data.assignee) {
    owns.push('assignee.')
    const tag = tagOf('assignee', handleOf(data.assignee))
    if (tag) labels[tag[0]] = tag[1]
  } else if (!data.assigneeId) owns.push('assignee.')
  return { labels, unset, owns }
}

export function stateOf(state: { name?: string; type?: string } | undefined) {
  return state?.type ?? state?.name?.toLowerCase() ?? null
}

type Lifecycle = Omit<Extract<ExternalEvent, { kind: 'lifecycle' }>, 'kind' | 'channel' | 'thread' | 'author'>

/**
 * An issue's webhook as a lifecycle event, by whoever did it. `bot` is the user of the app that
 * reads, when it has one: what that app did itself opens no root.
 */
export function issueLifecycle(payload: IssuePayload, bot: string | null): { lifecycle: Lifecycle; author: ExternalAuthor } | null {
  if (payload.type !== 'Issue' || !payload.data?.identifier) return null
  const { data } = payload
  const created = payload.action === 'create'
  if (!created && payload.action !== 'update') return null
  const retitled = payload.action === 'update' && (payload.updatedFrom?.title !== undefined || payload.updatedFrom?.description !== undefined)
  const state = stateOf(data.state)
  const own = payload.actor?.id !== undefined && payload.actor.id === bot
  // An edit opens the thread of an issue the board hasn't seen, so issues that predate the
  // mirror, or moved into a mirrored team, come in when someone next touches them. Not an
  // issue the board created (its root is recorded when the post returns, and an edit in
  // that window would open a second one), and not Linear's own automations or an archive,
  // which sweep through old issues in bulk.
  const opens = created
    ? !own
    : !own && (bot === null || data.creatorId !== bot) && payload.actor?.type === 'user' && !data.archivedAt
  const properties = propertiesOf(data)
  return {
    author: author(payload.actor, own),
    lifecycle: {
      type: created ? 'issue.created' : 'issue.updated',
      title: `${data.identifier}: ${data.title}`,
      url: data.url ?? payload.url ?? null,
      body: bodyOf(data.description),
      labels: { issue: data.identifier, ...(state ? { state } : {}), ...properties.labels },
      unset: properties.unset,
      owns: properties.owns,
      reply: null,
      createRoot: opens,
      ...(retitled ? { retitled: true } : {}),
    },
  }
}

const Actor = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  url: z.string(),
  avatarUrl: z.string().nullable(),
  type: z.string(),
  service: z.string(),
}).partial()

const Webhook = z.object({
  action: z.enum(['create', 'update', 'remove']),
  actor: Actor.nullish().transform((actor) => actor ?? undefined),
})

const AttachmentData = z.object({
  id: z.string(),
  issueId: z.string(),
  title: z.string(),
  url: z.string(),
  sourceType: z.string().nullish(),
  metadata: z.unknown().optional(),
})

const AttachmentPayload = Webhook.extend({
  type: z.literal('Attachment'),
  data: AttachmentData,
  updatedFrom: AttachmentData.pick({ title: true, url: true, metadata: true }).partial().nullish().transform((from) => from ?? undefined),
})
type AttachmentPayload = z.infer<typeof AttachmentPayload>

const DocumentData = z.object({
  id: z.string(),
  issueId: z.string(),
  title: z.string(),
})

const DocumentPayload = Webhook.extend({
  type: z.literal('Document'),
  url: z.string().nullish(),
  data: DocumentData,
  updatedFrom: DocumentData.pick({ title: true }).partial().loose().nullish().transform((from) => from ?? undefined),
})
type DocumentPayload = z.infer<typeof DocumentPayload>

const OnIssuePayload = z.discriminatedUnion('type', [
  AttachmentPayload,
  DocumentPayload,
])

export const LinearPullRequest = z.object({
  repo: z.string(),
  number: z.number(),
  status: z.string(),
  draft: z.boolean(),
})
export type LinearPullRequest = z.infer<typeof LinearPullRequest>

const Attachment = z.object({
  attachmentId: z.string(),
  title: z.string(),
  url: z.string(),
  pullRequest: LinearPullRequest.nullable(),
})

export const AttachmentAdded = Attachment.extend({
  type: z.literal('attachment.added'),
})

export const AttachmentUpdated = Attachment.extend({
  type: z.literal('attachment.updated'),
  previous: z.object({
    title: z.string().optional(),
    url: z.string().optional(),
    pullRequest: LinearPullRequest.nullable().optional(),
  }),
})
type AttachmentUpdated = z.infer<typeof AttachmentUpdated>

export const AttachmentRemoved = Attachment.extend({
  type: z.literal('attachment.removed'),
})

const AttachmentChange = z.discriminatedUnion('type', [
  AttachmentAdded,
  AttachmentUpdated,
  AttachmentRemoved,
])
type AttachmentChange = z.infer<typeof AttachmentChange>

const Document = z.object({
  documentId: z.string(),
  title: z.string(),
  url: z.string().nullable(),
})

export const DocumentAdded = Document.extend({
  type: z.literal('document.added'),
})

export const DocumentUpdated = Document.extend({
  type: z.literal('document.updated'),
  previous: z.object({
    title: z.string().optional(),
  }),
})

export const DocumentRemoved = Document.extend({
  type: z.literal('document.removed'),
})

const DocumentChange = z.discriminatedUnion('type', [
  DocumentAdded,
  DocumentUpdated,
  DocumentRemoved,
])
type DocumentChange = z.infer<typeof DocumentChange>

const GitHubPullRequest = z.object({
  repoLogin: z.string(),
  repoName: z.string(),
  number: z.number(),
  status: z.string(),
  draft: z.boolean(),
}).transform(({ repoLogin, repoName, ...rest }): LinearPullRequest => ({ repo: `${repoLogin}/${repoName}`, ...rest }))

function pullRequestOf(sourceType: string | null | undefined, metadata: unknown): LinearPullRequest | null {
  if (sourceType !== 'github') return null
  return GitHubPullRequest.safeParse(metadata).data ?? null
}

function previousAttachment({ data, updatedFrom = {} }: AttachmentPayload): AttachmentUpdated['previous'] {
  const { title, url, metadata } = updatedFrom
  if (metadata === undefined) return { title, url }
  return { title, url, pullRequest: pullRequestOf(data.sourceType, metadata) }
}

function attachmentOf(payload: AttachmentPayload): AttachmentChange {
  const { id, title, url, sourceType, metadata } = payload.data
  const attachment = { attachmentId: id, title, url, pullRequest: pullRequestOf(sourceType, metadata) }
  switch (payload.action) {
    case 'create': return { type: 'attachment.added', ...attachment }
    case 'update': return { type: 'attachment.updated', ...attachment, previous: previousAttachment(payload) }
    case 'remove': return { type: 'attachment.removed', ...attachment }
  }
}

function documentOf(payload: DocumentPayload): DocumentChange {
  const document = { documentId: payload.data.id, title: payload.data.title, url: payload.url ?? null }
  switch (payload.action) {
    case 'create': return { type: 'document.added', ...document }
    case 'update': return { type: 'document.updated', ...document, previous: { title: payload.updatedFrom?.title } }
    case 'remove': return { type: 'document.removed', ...document }
  }
}

const summarized = ({ updatedFrom }: DocumentPayload) =>
  updatedFrom !== undefined && 'summary' in updatedFrom && Object.keys(updatedFrom).every((key) => key === 'summary' || key === 'updatedAt')

function onIssue(raw: unknown) {
  const { data: payload } = OnIssuePayload.safeParse(raw)
  if (!payload || (payload.type === 'Document' && summarized(payload))) return null
  return payload
}

/** An attachment or a document on an issue, as its webhook says it. Null for any other webhook. */
export function changeOf(raw: unknown): AttachmentChange | DocumentChange | null {
  const payload = onIssue(raw)
  if (!payload) return null
  return payload.type === 'Attachment' ? attachmentOf(payload) : documentOf(payload)
}

type OnIssue = { lifecycle: Lifecycle; author: ExternalAuthor; issue: string }

/**
 * An attachment's or a document's event. Its webhook names the issue by ID alone, so it opens no
 * root, and it labels nothing: what one shows is its sync function's to say.
 */
export function changeLifecycle(raw: unknown, bot: string | null): OnIssue | null {
  const payload = onIssue(raw)
  if (!payload) return null
  const { type, title, url } = payload.type === 'Attachment' ? attachmentOf(payload) : documentOf(payload)
  return {
    issue: payload.data.issueId,
    author: author(payload.actor, payload.actor?.id !== undefined && payload.actor.id === bot),
    lifecycle: { type, title, url, labels: {}, unset: [], reply: null, createRoot: false },
  }
}

/** The issue a comment is on, as the comment's webhook carries it. */
type CommentedIssue = { id?: string; identifier?: string; title?: string; url?: string }
type CommentData = { id?: string; body?: string | null; issueId?: string | null; user?: User | null; issue?: CommentedIssue | null }

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Linear's webhook, as a connector's delivery kept it: nothing for a body that isn't one. */
function payloadOf(body: string): Record<string, unknown> {
  try {
    const payload: unknown = JSON.parse(body)
    return isObject(payload) ? payload : {}
  } catch {
    return {}
  }
}

/**
 * The issue a comment is on, as the comment's webhook says it: the root of a thread the board
 * doesn't have yet. It says the issue's ID, title, and link, and none of its state or
 * properties, which come with the issue's own next event. Null for a comment that names no issue.
 */
function commentedOn(issue: CommentedIssue | null | undefined, url: string | undefined): Lifecycle | null {
  // A comment's own link is its issue's, with the comment after the `#`.
  const link = issue?.url ?? url?.replace(/#.*$/, '')
  const identifier = issue?.identifier ?? /\/issue\/([A-Z0-9_]+-\d+)/i.exec(link ?? '')?.[1]?.toUpperCase()
  if (!identifier) return null
  return {
    type: 'issue.commented',
    title: `${identifier}: ${issue?.title ?? ''}`.trim(),
    url: link ?? null,
    labels: { issue: identifier },
    unset: [],
    reply: null,
    createRoot: true,
  }
}

/**
 * What a Linear webhook is on the board, for `connector()`'s `read`: each issue a thread, opened
 * by whichever of its events comes first, with its comments as replies, by whoever wrote them in
 * Linear, and its state and properties as labels. It reads the webhook alone, so it asks Linear
 * nothing and needs no token. An event about no issue (a project update, a cycle) is none.
 */
export function linearEvents(delivery: ConnectDelivery, channel: string): ExternalEvent[] {
  const payload = payloadOf(delivery.body)
  if (!isObject(payload.data)) return []
  switch (payload.type) {
    case 'Issue': {
      const issue = payload as unknown as IssuePayload
      if (typeof issue.data.id !== 'string') return []
      const found = issueLifecycle(issue, null)
      if (!found) return []
      // A thread goes by its issue's ID, which stays the same when the issue is renamed or moved
      // to another team. So the root says the issue as it is now after every change: a new
      // title, a new description, and the ID a move gives it.
      const lifecycle = issue.action === 'update' ? { ...found.lifecycle, retitled: true } : found.lifecycle
      return [{ kind: 'lifecycle', channel, thread: `${channel}:${issue.data.id}`, author: found.author, ...lifecycle }]
    }
    case 'Comment': {
      const data = payload.data as CommentData
      const issueId = data.issueId ?? data.issue?.id
      // A comment on a project update or a document is on no issue.
      if (typeof data.id !== 'string' || typeof issueId !== 'string') return []
      const at = { channel, thread: `${channel}:${issueId}` }
      const by = author(data.user ?? (payload.actor as User | undefined), false)
      const text = typeof data.body === 'string' ? data.body.trim() : ''
      switch (payload.action) {
        case 'create': {
          if (!text) return []
          // An issue that opened before its events came here gets its root from what the comment says of it.
          const about = commentedOn(data.issue, typeof payload.url === 'string' ? payload.url : undefined)
          return [
            ...(about ? [{ kind: 'lifecycle' as const, ...at, author: by, ...about }] : []),
            { kind: 'message', ...at, subthread: null, message: data.id, isRoot: false, text, context: null, author: by },
          ]
        }
        case 'update':
          return text ? [{ kind: 'edited', ...at, subthread: null, message: data.id, text, author: by }] : []
        case 'remove':
          return [{ kind: 'deleted', ...at, subthread: null, message: data.id }]
        default:
          return []
      }
    }
    default:
      return []
  }
}
