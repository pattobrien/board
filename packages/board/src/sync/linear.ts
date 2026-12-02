import { ChatSyncProvider, type ChatInput } from './chat-provider.ts'
import type { Adapter, Message as ChatMessage } from 'chat'
import type { ExternalAuthor } from '../contract/external.ts'
import { markdownOf } from './chat.ts'
import { z } from 'zod'
import { envelope, eventSchema } from './events.ts'
import { UnreadableError, type ProviderDelivery, type ProviderPost, type ReceivedEvent, type ResolvedTarget, type SyncContext } from './provider.ts'
import { createLinearAdapter } from '@chat-adapter/linear'
import { connectChat } from './connect.ts'
import { ownWrites, type OwnWrites } from './own-writes.ts'
import { channels, type SyncFn, type SyncUnit } from './fn.ts'
import { slug, tagOf } from './tags.ts'
import type { SourceMessage, SourceRead } from '../api/routes.ts'
import { block } from '../contract/blocks.ts'
import { checkValue } from '../contract/data-values.ts'
import { schemaId, type SchemaDefinition } from '../contract/data-schemas.ts'

export const LinearEvent = eventSchema('linear', 'comment')
export type LinearEvent = z.infer<typeof LinearEvent>

export type LinearAdapterOptions = {
  /**
   * A Vercel Connect connector (`'linear/acme'`) holding a Linear app's token: board builds the
   * Chat SDK adapter from it. Or your own adapter from `createLinearAdapter`, in its default
   * `comments` mode, with the app's own token: the adapter skips what its token's user writes.
   */
  adapter: Adapter | string
  apiKey?: never
  webhookSecret?: never
  apiUrl?: never
}
export type LinearKeyOptions = {
  apiKey: string
  webhookSecret: string
  apiUrl?: string
  adapter?: never
}
export type LinearOptions = LinearAdapterOptions | LinearKeyOptions

/**
 * Syncs Linear with the board: `app` is a Vercel Connect connector (`'linear/acme'`) or the
 * options, and `sync` is what each event does, both ways, like `teams({ ENG: 'dev' })`. Each
 * issue is a thread: its comments are replies, and a board root in a mirrored team opens an issue.
 */
export function linear(app: string | LinearOptions, sync: SyncFn<LinearEvent>): LinearProvider {
  return new LinearProvider(typeof app === 'string' ? { adapter: app } : app, sync)
}

/**
 * Routes each event by its Linear team. Keys are team keys (`'ENG'`, the prefix of `ENG-123`);
 * values are a board channel to `mirror`, or a sync function.
 */
export const teams = (map: Record<string, SyncUnit<LinearEvent>>): SyncFn<LinearEvent> => channels(map)

type User = { id?: string; name?: string; displayName?: string; url?: string; avatarUrl?: string | null; type?: string }

/** A person's handle, the end of their profile URL (`…/profiles/ada`), as the adapter reads it. */
const handleOf = (user: User | undefined) => /\/profiles\/([^/?#]+)/.exec(user?.url ?? '')?.[1] ?? user?.displayName ?? user?.name

const author = (user: User | undefined, isBot: boolean): ExternalAuthor => ({
  id: `linear:user:${user?.id ?? 'unknown'}`,
  handle: handleOf(user) ?? 'unknown',
  name: user?.name ?? user?.displayName ?? 'unknown',
  avatar: user?.avatarUrl ?? null,
  // A webhook's actor is a person (`user`) or an app (`OauthClient`, `Integration`).
  isBot: isBot || (user?.type !== undefined && user.type !== 'user'),
})

/** `ENG` from `ENG-123`, or from a Linear URL that names an issue (`…/issue/ENG-123/…`). */
const teamOf = (identifierOrUrl: string | undefined | null) => /(?:^|\/issue\/)([A-Z0-9_]+)-\d+/i.exec(identifierOrUrl ?? '')?.[1]?.toUpperCase() ?? null

type CommentData = { id: string; body?: string; issueId?: string; parentId?: string | null; user?: User; issue?: { id?: string; identifier?: string } }
type CommentPayload = { type: 'Comment'; action: string; url?: string; data: CommentData; organizationId: string }
type IssueData = {
  id: string; identifier: string; title: string; url?: string; description?: string | null
  team?: { key?: string }; state?: { name?: string; type?: string }
  creatorId?: string | null; archivedAt?: string | null
  priority?: number; priorityLabel?: string
  assigneeId?: string | null; assignee?: User | null
  labels?: { name?: string }[]
  projectId?: string | null; project?: { name?: string } | null
}
type IssuePayload = {
  type: 'Issue'; action: string; url?: string; data: IssueData
  updatedFrom?: { stateId?: unknown; title?: unknown; description?: unknown }; actor?: User; webhookId?: string; webhookTimestamp?: number
}

/** An issue's description, or null when it has none. */
const bodyOf = (description: string | null | undefined) => description?.trim() || null

/**
 * An issue's properties as board labels: `priority=high`, `project=v0-accessibility`, a label per
 * Linear label (`tag.bug`), and its assignee (`assignee.ada`). Only what the payload says: a
 * property it carries empty is unset, and one it names without its details is left as it was.
 * Linear leaves an empty assignee or project out of the payload rather than sending `null`, so
 * either one missing, with no ID either, is empty.
 * `priority` and `project` are single keys, so they're unset by name; `tag.` and `assignee.` are
 * prefixes the mirror owns, so a key under them that Linear doesn't have goes.
 */
function propertiesOf(data: IssueData): { labels: Record<string, string>; unset: string[]; owns: string[] } {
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
type AttachedPayload = {
  type: 'Attachment' | 'Document'; action: string; data: { id: string; issueId?: string | null }
  updatedFrom?: Record<string, unknown>; actor?: User; webhookId?: string; webhookTimestamp?: number
}
const FIELDS_ON_ROOT = { Attachment: ['title', 'subtitle', 'url', 'sourceType'], Document: ['title', 'trashed', 'archivedAt', 'issueId'] }
type LinearRaw = { kind?: string; comment?: { url?: string; issueId?: string; parentId?: string; id?: string; body?: string; user?: { avatarUrl?: string } } }

/** The adapter's own parsing, and its client for a Connect token outside a webhook. */
type LinearAdapter = Adapter & {
  linearClient: LinearClient
  defaultBotUserId: string | null
  isConnectMode(): boolean
  withConnectClient<T>(organizationId: string | undefined, fn: () => Promise<T>): Promise<T>
  parseMessage(raw: { kind: 'comment'; comment: Record<string, unknown>; organizationId: string }): ChatMessage
}

type Issue = {
  id: string; identifier: string; title: string; url: string; description?: string | null
  state?: Promise<{ name?: string; type?: string } | undefined>
  team?: Promise<{ key?: string } | undefined>
  creator?: Promise<User | undefined>
  priority?: number; priorityLabel?: string
  project?: Promise<{ name?: string } | undefined>
  assignee?: Promise<User | undefined>
  labels?: () => Promise<{ nodes: { name?: string }[] }>
}
type LinearClient = {
  client: { rawRequest<T>(query: string, variables: Record<string, unknown>): Promise<{ data?: T }> }
  teams(args: { filter: { key: { eq: string } } }): Promise<{ nodes: { id: string; key: string }[] }>
  issue(id: string): Promise<Issue>
  createIssue(input: { teamId: string; title: string; description: string }): Promise<{ issueId?: string }>
  updateIssue(id: string, input: { description: string }): Promise<unknown>
}

/** The copy of an issue the board opened: the issue itself, not a comment. */
const OPENED = 'issue'
const openedId = (issue: string | undefined) => `issue:${issue}`
/** A root's copy: one the board opened, or imported (`lifecycle:<event>`, `root:<event>`). Comment IDs are UUIDs. */
const isIssue = (message: string) => message === OPENED || message.includes(':')

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** `ENG:<issueId>`, or `ENG:<issueId>:c:<commentId>` (a comment thread): the team, and the issue's UUID. */
function parseThread(thread: string) {
  const match = /^([A-Z0-9_]+):([^:]+)(?::c:([^:]+))?$/i.exec(thread)
  if (!match) throw new Error(`invalid Linear thread: ${thread}`)
  return { team: match[1]!.toUpperCase(), issue: match[2]!, comment: match[3] ?? null }
}

/** A board message's first line, as an issue title: Linear titles are plain text. */
function titleOf(markdown: string) {
  // Without the label `render` opens a message with (`**ada**: `, on a line of its own before a block): the description keeps it.
  const line = markdown.replace(/^\*\*[^*\n]+\*\*:\s*/, '').split('\n').map((text) => text.trim()).find(Boolean) ?? ''
  return line.replace(/\*\*|__|`/g, '').replace(/^[#>\s]+/, '').replace(/\s+/g, ' ').trim().slice(0, 255) || 'Untitled'
}

function stateOf(state: { name?: string; type?: string } | undefined) {
  return state?.type ?? state?.name?.toLowerCase() ?? null
}

type ReadIssue = {
  id: string; identifier: string; title: string; description?: string | null; url: string; createdAt: string
  priority?: number; priorityLabel?: string
  state?: { name?: string } | null; assignee?: User | null; creator?: User | null; project?: { name?: string } | null
  labels?: { nodes: { name?: string }[] }
  comments?: { nodes: ReadComment[]; pageInfo?: Page }
}
type ReadComment = { id: string; body?: string; createdAt: string; user?: User | null }
type Page = { hasNextPage: boolean; endCursor?: string | null }

const link = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'url'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 512 },
    url: { type: 'string', format: 'uri', maxLength: 2048 },
    subtitle: { type: 'string', maxLength: 512 },
    source: { type: 'string', minLength: 1, maxLength: 64, description: 'Where the link points, as Linear names it, such as github or slack' },
  },
} satisfies SchemaDefinition
const document = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'url'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 512 },
    url: { type: 'string', format: 'uri', maxLength: 2048 },
  },
} satisfies SchemaDefinition

/** The block a root that Linear made carries: declare it in `board({ schemas: [linearIssue] })`. */
export const linearIssue = {
  name: 'linear-issue',
  version: 1,
  description: 'A Linear issue, by its identifier, title and link, with the links and documents attached to it.',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['identifier', 'title', 'url'],
    properties: {
      identifier: { type: 'string', minLength: 3, maxLength: 32, description: 'Issue identifier, such as ENG-123' },
      title: { type: 'string', minLength: 1, maxLength: 1024 },
      url: { type: 'string', format: 'uri', maxLength: 2048 },
      links: { type: 'array', maxItems: 32, items: link },
      documents: { type: 'array', maxItems: 32, items: document },
    },
  },
} satisfies { name: string; version: number; description: string; schema: SchemaDefinition }

const ISSUE_BLOCK = schemaId(linearIssue.name, linearIssue.version)
const ATTACHED_MAX = 32
const ISSUE_BLOCK_MAX = 4000

type Attached = {
  attachments?: { nodes: { title?: string | null; subtitle?: string | null; url?: string | null; sourceType?: string | null; createdAt: string }[] }
  documents?: { nodes: { title?: string | null; url?: string | null; trashed?: boolean | null; archivedAt?: string | null; createdAt: string }[] }
}
type AttachedIssue = Attached & { id: string; identifier: string; title: string; url: string; description?: string | null; team?: { key?: string } | null }

const ATTACHED_FIELDS = `attachments(first: ${ATTACHED_MAX}) { nodes { title subtitle url sourceType createdAt } }
  documents(first: ${ATTACHED_MAX}) { nodes { title url trashed archivedAt createdAt } }`
const ATTACHED_ISSUE_FIELDS = `id identifier title url description team { key } ${ATTACHED_FIELDS}`

async function attachedIssue(client: LinearClient, id: string): Promise<AttachedIssue | null> {
  const { data } = await client.client.rawRequest<{ issues: { nodes: AttachedIssue[] } }>(
    `query BoardIssueAttached($id: ID!) { issues(filter: { id: { eq: $id } }, includeArchived: true, first: 1) { nodes { ${ATTACHED_ISSUE_FIELDS} } } }`,
    { id },
  )
  return data?.issues.nodes[0] ?? null
}

const oldestFirst = <T extends { createdAt: string }>(nodes: T[]) => [...nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt))

function linksOf(attached: Attached) {
  return oldestFirst(attached.attachments?.nodes ?? [])
    .map(({ title, subtitle, url, sourceType }) => ({
      title: (title?.trim() || url || '').slice(0, 512),
      url: url ?? '',
      ...(subtitle?.trim() ? { subtitle: subtitle.trim().slice(0, 512) } : {}),
      ...(sourceType && sourceType !== 'unknown' ? { source: sourceType.slice(0, 64) } : {}),
    }))
    .filter((item) => /^https?:\/\//i.test(item.url) && checkValue(link, item) === null)
}

function documentsOf(attached: Attached) {
  return oldestFirst(attached.documents?.nodes ?? [])
    .filter(({ trashed, archivedAt }) => !trashed && !archivedAt)
    .map(({ title, url }) => ({ title: (title?.trim() || 'Untitled').slice(0, 512), url: url ?? '' }))
    .filter((item) => checkValue(document, item) === null)
}

function issueBlock(issue: { identifier: string; title: string; url: string }, attached: Attached): string {
  const links = linksOf(attached)
  const documents = documentsOf(attached)
  const drawn = () =>
    block(ISSUE_BLOCK, {
      identifier: issue.identifier, title: issue.title, url: issue.url,
      ...(links.length ? { links } : {}),
      ...(documents.length ? { documents } : {}),
    })
  while (drawn().length > ISSUE_BLOCK_MAX && links.length + documents.length > 0) (links.length >= documents.length ? links : documents).pop()
  return drawn()
}

const rootBody = (issue: { identifier: string; title: string; url: string; description?: string | null }, attached: Attached) =>
  [issueBlock(issue, attached), bodyOf(issue.description)].filter(Boolean).join('\n\n')

const ISSUE_FIELDS = `id identifier title description url createdAt priority priorityLabel
  state { name } assignee { name displayName url } creator { name displayName url } project { name }
  labels(first: 10) { nodes { name } }`
// Linear caps a query's complexity, so a page of issues is smaller than the 200 a read can ask for.
const ISSUES_PER_PAGE = 100
const DESCRIPTION_IN_LIST = 1500
const MAX_COMMENTS = 1000

/** What a read names: a project (by its link), a team (by its key), or an issue (by its ID or link). */
function readTargetOf(target: string): { kind: 'project'; slugId: string } | { kind: 'team'; key: string } | { kind: 'issue'; id: string } {
  const project = /\/project\/(?:[^/?#]*-)?([0-9a-f]{8,})(?:[/?#]|$)/i.exec(target)
  if (project) return { kind: 'project', slugId: project[1]! }
  const issue = /(?:^|\/issue\/)([A-Z0-9_]+-\d+)(?:[/?#]|$)/i.exec(target.trim())
  if (issue) return { kind: 'issue', id: issue[1]!.toUpperCase() }
  if (/^[A-Z0-9_]+$/i.test(target.trim())) return { kind: 'team', key: target.trim().toUpperCase() }
  throw new UnreadableError('invalid_target', `can't read ${target} from Linear: name a project by its link, a team by its key (ENG), or an issue (ENG-123)`)
}

/** An issue as a read shows it: its title, its properties on one line, its link, and what it says. */
function issueMessage(issue: ReadIssue, descriptionMax: number | null): SourceMessage {
  const properties = [
    issue.state?.name,
    issue.priority ? issue.priorityLabel : undefined,
    issue.assignee ? `assigned to ${handleOf(issue.assignee)}` : 'unassigned',
    issue.project?.name,
    ...(issue.labels?.nodes ?? []).map((label) => label.name),
  ].filter(Boolean)
  const description = bodyOf(issue.description)
  const shown = description && descriptionMax !== null && description.length > descriptionMax ? `${description.slice(0, descriptionMax)}…` : description
  return {
    id: issue.identifier,
    thread: issue.identifier,
    author: handleOf(issue.creator ?? undefined) ?? 'unknown',
    text: [`${issue.identifier}: ${issue.title}\n${properties.join(' · ')}\n${issue.url}`, shown].filter(Boolean).join('\n\n'),
    createdAt: issue.createdAt,
    replies: issue.comments?.nodes.length ?? 0,
    files: [],
  }
}

function fromConnector(connector: string) {
  const connected = async () => (await connectChat()).connectLinearAdapter(connector)
  return createLinearAdapter({
    accessToken: async () => (await connected()).accessToken(),
    webhookVerifier: async (request, body) => (await connected()).webhookVerifier(request, body),
    mode: 'comments',
  })
}

function fromKey({ apiKey, webhookSecret, apiUrl }: LinearKeyOptions) {
  if (!apiKey) throw new Error('linear needs an API key: linear({ apiKey, webhookSecret }, teams({ … }))')
  if (!webhookSecret) throw new Error("linear needs its webhook's signing secret: linear({ apiKey, webhookSecret }, teams({ … }))")
  return createLinearAdapter({ apiKey, webhookSecret, mode: 'comments', ...(apiUrl ? { apiUrl } : {}) })
}

export class LinearProvider extends ChatSyncProvider<LinearEvent> {
  private readonly linear: LinearAdapter
  private readonly teamIds = new Map<string, string>()
  private readonly own: OwnWrites | undefined

  constructor(given: LinearOptions, sync: SyncFn<LinearEvent>) {
    const own = given.adapter === undefined ? ownWrites() : undefined
    const adapter = (given.adapter === undefined
      ? fromKey(given)
      : typeof given.adapter === 'string'
        ? fromConnector(given.adapter)
        : given.adapter) as unknown as LinearAdapter
    const api = <T>(fn: () => Promise<T>) => (adapter.isConnectMode() ? adapter.withConnectClient(undefined, fn) : fn())
    const redraw = (key: string, headers: Headers, payload: AttachedPayload, issue: AttachedIssue): ReceivedEvent[] => {
      const team = (issue.team?.key ?? teamOf(issue.identifier))?.toUpperCase()
      if (!team) return []
      return [{
        event: {
          kind: 'lifecycle',
          channel: `${key}:${team}`,
          thread: `${key}:${team}:${issue.id}`,
          type: 'issue.updated',
          title: `${issue.identifier}: ${issue.title}`,
          url: issue.url,
          body: rootBody(issue, issue),
          labels: { issue: issue.identifier },
          unset: [],
          reply: null,
          createRoot: false,
          retitled: true,
          author: author(payload.actor, false),
        },
        raw: payload,
        dedupe: `lifecycle:${headers.get('linear-delivery') ?? `${payload.webhookId}:${payload.webhookTimestamp}`}:${issue.id}`,
      }]
    }
    super({
      platform: 'linear',
      adapter,
      ...(own ? { ownWrites: own } : {}),
      canStartThreads: true,
      // Checked against Linear by the class's own `resolveChannel` and `resolveTarget`, which reach its API.
      resolveChannel: (key) => Promise.resolve(key.toUpperCase()),
      resolveTarget: (target) => Promise.resolve({ target, channel: target, kind: 'channel' }),
      // A comment thread (`ENG:<issue>:c:<comment>`) belongs to its issue (`ENG:<issue>`).
      groupThread: (thread) => thread.replace(/:c:[^:]+$/, ''),
      channelOf: (thread) => thread.slice(0, thread.indexOf(':')),
      // The board's IDs carry the team, which Chat SDK's don't: `ENG:<issue>` is `<issue>` there.
      toChatId: (id) => id.slice(id.indexOf(':') + 1),
      isRoot: () => false,
      context: () => null,
      // Linear's own markdown; Chat SDK's text flattens it.
      markdown(message: ChatMessage) {
        const body = (message.raw as LinearRaw | null)?.comment?.body
        return typeof body === 'string' && body.trim() ? body.trim() : markdownOf(message)
      },
      async avatar(message: ChatMessage) {
        return (message.raw as LinearRaw | null)?.comment?.user?.avatarUrl ?? null
      },
      // The adapter only emits new comments: edits and deletes come through here.
      missed(_headers, body) {
        let payload: CommentPayload
        try {
          payload = JSON.parse(body) as CommentPayload
        } catch {
          return []
        }
        if (payload.type !== 'Comment') return []
        const { data } = payload
        const skipped = own !== undefined && payload.action === 'create' && data.user?.id !== undefined && data.user.id === adapter.defaultBotUserId
        if (payload.action !== 'update' && payload.action !== 'remove' && !skipped) return []
        const issueId = data.issueId ?? data.issue?.id
        if (!issueId || !data.user) return []
        const message = adapter.parseMessage({
          kind: 'comment',
          organizationId: payload.organizationId,
          comment: {
            ...data, issueId, parentId: data.parentId ?? undefined, url: payload.url,
            user: { type: 'user', id: data.user.id, displayName: handleOf(data.user) ?? 'unknown', fullName: data.user.name ?? 'unknown', email: undefined, avatarUrl: data.user.avatarUrl ?? undefined },
          },
        })
        if (skipped) return [{ kind: 'message', message }]
        // The board's own comments: it made the change, so it already has it.
        if (message.author.isMe && !own) return []
        return payload.action === 'update'
          ? [{ kind: 'edited', message }]
          : [{ kind: 'deleted', thread: message.threadId, message: message.id, raw: payload }]
      },
      async intercept(key, headers, body): Promise<ReceivedEvent[]> {
        let payload: IssuePayload | AttachedPayload
        try {
          payload = JSON.parse(body) as IssuePayload | AttachedPayload
        } catch {
          return []
        }
        if (payload.type === 'Attachment' || payload.type === 'Document') {
          const changed = payload.updatedFrom ?? {}
          if (payload.action === 'update' && !FIELDS_ON_ROOT[payload.type].some((field) => field in changed)) return []
          const issues = [...new Set([payload.data?.issueId, changed.issueId].filter((id): id is string => typeof id === 'string' && id !== ''))]
          const found = await Promise.all(issues.map((id) => api(() => attachedIssue(adapter.linearClient, id))))
          return found.flatMap((issue) => (issue ? redraw(key, headers, payload, issue) : []))
        }
        if (payload.type !== 'Issue' || !payload.data?.identifier) return []
        const { data } = payload
        const created = payload.action === 'create'
        if (!created && payload.action !== 'update') return []
        const retitled = payload.action === 'update' && (payload.updatedFrom?.title !== undefined || payload.updatedFrom?.description !== undefined)
        const team = data.team?.key ?? teamOf(data.identifier)!
        const state = stateOf(data.state)
        // An issue the board opened: its root is the board's, recorded when the post returns,
        // so this event only labels it, and never opens a second root for the same issue.
        const bot = adapter.defaultBotUserId
        const byToken = payload.actor?.id !== undefined && payload.actor.id === bot
        const opened = own ? await own.has(openedId(data.id)) : bot !== null && data.creatorId === bot
        const mine = own ? byToken && opened : byToken
        // An edit opens the thread of an issue the board hasn't seen, so issues that predate the
        // mirror, or moved into a mirrored team, come in when someone next touches them. Not an
        // issue the board created (its root is recorded when the post returns, and an edit in
        // that window would open a second one), and not Linear's own automations or an archive,
        // which sweep through old issues in bulk.
        const opens = created
          ? !mine
          : !mine && !opened && payload.actor?.type === 'user' && !data.archivedAt
        const delivery = headers.get('linear-delivery') ?? `${payload.webhookId}:${payload.webhookTimestamp}`
        const properties = propertiesOf(data)
        const url = data.url ?? payload.url ?? null
        const drawn = url !== null && (opens || (retitled && !opened)) ? { identifier: data.identifier, title: data.title, url, description: data.description } : null
        return [{
          event: {
            kind: 'lifecycle',
            channel: `${key}:${team}`,
            thread: `${key}:${team}:${data.id}`,
            type: created ? 'issue.created' : 'issue.updated',
            title: `${data.identifier}: ${data.title}`,
            url,
            body: drawn ? rootBody(drawn, (await api(() => attachedIssue(adapter.linearClient, data.id))) ?? {}) : bodyOf(data.description),
            labels: { issue: data.identifier, ...(state ? { state } : {}), ...properties.labels },
            unset: properties.unset,
            owns: properties.owns,
            reply: null,
            createRoot: opens,
            ...(retitled ? { retitled: true } : {}),
            author: author(payload.actor, own ? false : mine),
          },
          raw: payload,
          dedupe: `lifecycle:${delivery}`,
        }]
      },
    }, sync)
    this.linear = adapter
    this.own = own
  }

  protected override writeId(_thread: string, message: string): string {
    return message
  }

  /**
   * Runs a Linear API call. A Connect token lives in the adapter's request context, which only a
   * webhook sets up: anything else (a delivery, a root fetched on a later pull) asks for one here.
   */
  private async api<T>(fn: () => Promise<T>): Promise<T> {
    await this.ready()
    return this.linear.isConnectMode() ? this.linear.withConnectClient(undefined, fn) : fn()
  }

  /**
   * A project's or team's issues, newest first, or one issue and its comments, read on demand:
   * nothing is synced or stored. `next` pages past a read's `limit`.
   */
  override async read(target: string, { limit, after }: { limit: number; after: string | null }): Promise<SourceRead> {
    const wanted = readTargetOf(target)
    const query = <T>(text: string, variables: Record<string, unknown>) =>
      this.api(async () => (await this.client().client.rawRequest<T>(text, variables)).data)
    if (wanted.kind === 'issue') {
      // Linear pages comments by its own order, so read them all and page oldest first here.
      let issue: ReadIssue | null = null
      const comments: ReadComment[] = []
      let cursor: string | null = null
      do {
        const data: { issue: ReadIssue | null } | undefined = await query<{ issue: ReadIssue | null }>(
          `query BoardReadIssue($id: String!, $first: Int!, $after: String) { issue(id: $id) { ${ISSUE_FIELDS}
            comments(first: $first, after: $after) { nodes { id body createdAt user { name displayName url } } pageInfo { hasNextPage endCursor } } } }`,
          { id: wanted.id, first: ISSUES_PER_PAGE, after: cursor },
        )
        if (!data?.issue) throw new UnreadableError('channel_not_found', `no Linear issue ${wanted.id}`)
        issue = data.issue
        comments.push(...(issue.comments?.nodes ?? []))
        const page: Page | undefined = issue.comments?.pageInfo
        cursor = page?.hasNextPage ? page.endCursor ?? null : null
      } while (cursor !== null && comments.length < MAX_COMMENTS)
      comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      const from = after === null ? 0 : Math.max(0, Number.parseInt(after, 10) || 0)
      const shown = comments.slice(from, from + Math.min(limit, ISSUES_PER_PAGE))
      const to = from + shown.length
      return {
        channel: teamOf(issue.identifier) ?? wanted.id,
        name: null,
        thread: issue.identifier,
        messages: [
          ...(from === 0 ? [{ ...issueMessage(issue, null), replies: comments.length }] : []),
          ...shown.map((comment) => ({
            id: comment.id, thread: issue.identifier, author: handleOf(comment.user ?? undefined) ?? 'unknown',
            text: comment.body ?? '', createdAt: comment.createdAt, replies: 0, files: [],
          })),
        ],
        more: to < comments.length,
        next: to < comments.length ? String(to) : null,
      }
    }
    let filter: Record<string, unknown>
    let channel: string
    let name: string | null
    if (wanted.kind === 'project') {
      const data = await query<{ projects: { nodes: { id: string; name: string; url: string }[] } }>(
        'query BoardReadProject($slugId: String!) { projects(filter: { slugId: { eq: $slugId } }, first: 1) { nodes { id name url } } }',
        { slugId: wanted.slugId },
      )
      const project = data?.projects.nodes[0]
      if (!project) throw new UnreadableError('channel_not_found', `no Linear project ${target}`)
      filter = { project: { id: { eq: project.id } } }
      channel = project.url
      name = project.name
    } else {
      await this.team(wanted.key)
      filter = { team: { key: { eq: wanted.key } } }
      channel = wanted.key
      name = null
    }
    const data = await query<{ issues: { nodes: ReadIssue[]; pageInfo: Page } }>(
      `query BoardReadIssues($filter: IssueFilter, $first: Int!, $after: String) {
        issues(filter: $filter, first: $first, after: $after) { nodes { ${ISSUE_FIELDS} comments(first: 20) { nodes { id createdAt } } } pageInfo { hasNextPage endCursor } } }`,
      { filter, first: Math.min(limit, ISSUES_PER_PAGE), after },
    )
    const issues = data?.issues
    return {
      channel,
      name,
      thread: null,
      messages: (issues?.nodes ?? []).map((issue) => issueMessage(issue, DESCRIPTION_IN_LIST)),
      more: issues?.pageInfo.hasNextPage ?? false,
      next: issues?.pageInfo.hasNextPage ? issues.pageInfo.endCursor ?? null : null,
    }
  }

  override async resolveChannel(key: string) {
    await this.team(key)
    return key.toUpperCase()
  }

  /**
   * `ENG` is a team; `ENG:<uuid>`, a bare UUID, or `ENG-12` is an issue, by its team and UUID:
   * comments come in under the UUID, which stays when the issue is renamed.
   */
  override async resolveTarget(target: string): Promise<ResolvedTarget> {
    if (/:c:[^:]+$/.test(target)) throw new Error(`a comment thread can't be a target; sync its issue, ${target.replace(/:c:[^:]+$/, '')}`)
    if (/^[A-Z0-9_]+$/i.test(target)) return { target: target.toUpperCase(), channel: target.toUpperCase(), kind: 'channel' }
    const scoped = /^([A-Z0-9_]+):([^:]+)$/i.exec(target)
    if (scoped && UUID.test(scoped[2]!)) return { target: `${scoped[1]!.toUpperCase()}:${scoped[2]}`, channel: scoped[1]!.toUpperCase(), kind: 'thread' }
    if (!UUID.test(target) && !/^[A-Z0-9_]+-\d+$/i.test(target)) throw new Error(`invalid Linear target: ${target}`)
    const issue = await this.api(() => this.client().issue(target))
    const team = teamOf(issue.identifier) ?? (await this.api(async () => (await issue.team)?.key))
    if (!team) throw new Error(`Linear didn't say which team ${target} is in`)
    return { target: `${team.toUpperCase()}:${issue.id}`, channel: team.toUpperCase(), kind: 'thread' }
  }

  override async fetchRoot(thread: string) {
    return this.api(async () => {
      const issue = await this.client().issue(parseThread(thread).issue)
      const [state, creator, project, assignee, tags, attached] = await Promise.all([issue.state, issue.creator, issue.project, issue.assignee, issue.labels?.(), attachedIssue(this.client(), issue.id)])
      const found = stateOf(state)
      const properties = propertiesOf({
        id: issue.id, identifier: issue.identifier, title: issue.title,
        priority: issue.priority, priorityLabel: issue.priorityLabel, project, assignee, labels: tags?.nodes,
      })
      return {
        text: `${issue.identifier}: ${issue.title}\n${issue.url}\n\n${rootBody(issue, attached ?? {})}`,
        raw: { issue: { id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url } },
        author: author(creator, false),
        labels: { issue: issue.identifier, ...(found ? { state: found } : {}), ...properties.labels },
      }
    })
  }

  private client() {
    return this.linear.linearClient
  }

  /** A team's ID from its key, which Linear's API asks for to open an issue. */
  private async team(key: string): Promise<string> {
    const wanted = key.toUpperCase()
    const known = this.teamIds.get(wanted)
    if (known) return known
    const { nodes } = await this.api(() => this.client().teams({ filter: { key: { eq: wanted } } }))
    const team = nodes.find((node) => node.key.toUpperCase() === wanted)
    if (!team) throw new UnreadableError('channel_not_found', `no Linear team ${wanted}`)
    this.teamIds.set(wanted, team.id)
    return team.id
  }

  // The channel is the comment's team, from its URL, or Linear's API when the URL doesn't say.
  protected override async normalize(key: string, input: ChatInput): Promise<ReceivedEvent> {
    const received = await super.normalize(key, input)
    if (input.kind === 'reaction') return received
    const raw = (input.kind === 'deleted' ? input.raw : input.message.raw) as (LinearRaw & CommentPayload) | null
    const comment = raw?.comment ?? raw?.data
    const issue = comment?.issueId ?? raw?.data?.issue?.id
    const root = (comment as { parentId?: string } | undefined)?.parentId || comment?.id
    if (!issue || !root) return received
    const team = teamOf(raw?.comment?.url ?? raw?.url) ?? teamOf(raw?.data?.issue?.identifier) ?? await this.teamOfIssue(issue)
    const thread = `${key}:${team}:${issue}`
    const event = { ...received.event, channel: `${key}:${team}`, thread, subthread: `${thread}:c:${root}` }
    return { ...received, event } as ReceivedEvent
  }

  private async teamOfIssue(id: string) {
    return this.api(async () => {
      const issue = await this.client().issue(id)
      const team = teamOf(issue.identifier) ?? (await issue.team)?.key
      if (!team) throw new Error(`Linear didn't say which team issue ${id} is in`)
      return team.toUpperCase()
    })
  }

  override inboxChannel(key: string, thread: string): string {
    return `${key}:${parseThread(thread.slice(key.length + 1)).team}`
  }

  /** A root in a mirrored team opens an issue, titled with its first line; a reply is a comment. */
  override async post(target: string, kind: ResolvedTarget['kind'], post: ProviderPost): Promise<ProviderDelivery> {
    if (kind === 'thread') {
      const sent = await this.api(() => super.post(target, kind, post))
      return { ...sent, thread: target }
    }
    const teamId = await this.team(target)
    const opening = () => this.api(() => this.client().createIssue({ teamId, title: titleOf(post.markdown), description: post.markdown }))
    const created = await (this.own ? this.own.write(opening, (issue) => openedId(issue.issueId)) : opening())
    if (!created.issueId) throw new Error(`Linear didn't return the issue it opened in ${target}`)
    return { thread: `${target.toUpperCase()}:${created.issueId}`, message: OPENED }
  }

  // Only an issue the board opened takes the root's text: one opened on Linear keeps its own description.
  override async edit(thread: string, message: string, post: ProviderPost) {
    if (message === OPENED) return void (await this.api(() => this.client().updateIssue(parseThread(thread).issue, { description: post.markdown })))
    if (!isIssue(message)) await this.api(() => super.edit(thread, message, post))
  }

  // An issue stays when its root is deleted on the board: closing it is a person's call.
  override async delete(thread: string, message: string) {
    if (!isIssue(message)) await this.api(() => super.delete(thread, message))
  }

  // Linear reacts to comments, not to issues, and the adapter can't take a reaction back.
  override async react(thread: string, message: string, emoji: string, added: boolean) {
    if (added && !isIssue(message)) await this.api(() => super.react(thread, message, emoji, added))
  }

  // Linear has no typing indicator for comments.
  override async startTyping() {}

  override event(context: SyncContext): LinearEvent {
    const base = envelope(this.platform, context.key, context.event, context.raw ?? {}, context.id)
    return LinearEvent.parse({ ...base, type: context.event.kind === 'message' ? 'comment' : base.type })
  }
}
