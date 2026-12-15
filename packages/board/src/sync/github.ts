import { ChatSyncProvider } from './chat-provider.ts'
import type { Adapter, Message as ChatMessage } from 'chat'
import { markdownOf } from './chat.ts'
import { z } from 'zod'
import { envelope, eventSchema } from './events.ts'
import type { PersonOf, ReceivedEvent, ResolvedTarget, SyncContext } from './provider.ts'
import { createGitHubAdapter } from '@chat-adapter/github'
import { connectGitHubAdapter } from '@vercel/connect/chat'
import { into, withRoutes, type SyncFn, type SyncUnit } from './fn.ts'
import { author, itemLifecycle, tagsOf, workflowRun, type Item, type User } from './github-events.ts'

/** `owner/repo:12` (and its review threads) → `owner/repo:pulls`; `owner/repo:issue:3` → `owner/repo:issues`. */
function channelOf(thread: string): string {
  const match = /^([^:]+):(issue:)?\d+/.exec(thread)
  return match ? `${match[1]}:${match[2] ? 'issues' : 'pulls'}` : thread
}

type Comment = { id: number; in_reply_to_id?: number; user?: User; body?: string }
type Repository = { name: string; owner: { login: string } }
type CommentPayload = {
  action?: string
  comment?: Comment
  issue?: { number?: number; pull_request?: unknown }
  pull_request?: { number?: number }
  repository?: Repository
}
/** The adapter's own parsing, so an edit lands on the same thread and message IDs as the comment it changes. */
type CommentParser = {
  encodeThreadId(id: { owner: string; repo: string; prNumber: number; type?: 'pr' | 'issue'; reviewCommentId?: number }): string
  parseIssueComment(comment: Comment, repository: Repository, number: number, threadId: string, type?: 'pr' | 'issue'): ChatMessage
  parseReviewComment(comment: Comment, repository: Repository, number: number, threadId: string): ChatMessage
}

type GitHubItem = Item & {
  number: number
  title: string
  html_url: string
  user?: User
  state: string
  draft?: boolean
  merged?: boolean
}
type GitHubClient = {
  rest: {
    pulls: { get(args: { owner: string; repo: string; pull_number: number }): Promise<{ data: GitHubItem }> }
    issues: { get(args: { owner: string; repo: string; issue_number: number }): Promise<{ data: GitHubItem }> }
    reactions?: {
      createForIssue(args: { owner: string; repo: string; issue_number: number; content: string }): Promise<unknown>
      listForIssue(args: { owner: string; repo: string; issue_number: number; content?: string; per_page?: number }): Promise<{ data: { id: number; content: string; user: { id: number } | null }[] }>
      deleteForIssue(args: { owner: string; repo: string; issue_number: number; reaction_id: number }): Promise<unknown>
    }
  }
}

const GitHubSubject = z.object({ type: z.enum(['pull_request', 'issue']), repo: z.string(), number: z.number().int().positive() })
const NativeItem = z.looseObject({
  number: z.number(), title: z.string(), html_url: z.string(),
  body: z.string().nullable().optional(), draft: z.boolean().optional(), state: z.string().optional(),
  base: z.looseObject({ ref: z.string() }).optional(), head: z.looseObject({ ref: z.string() }).optional(),
})
export const GitHubPayload = z.looseObject({ pull_request: NativeItem.optional(), issue: NativeItem.optional(), action: z.string().optional() })
const prTypes = ['pr.opened', 'pr.edited', 'pr.ready', 'pr.draft', 'pr.reopened', 'pr.synchronized', 'pr.closed', 'pr.labeled', 'pr.unlabeled', 'pr.assigned', 'pr.unassigned', 'review.submitted', 'review.dismissed'] as const
const ciTypes = ['ci.failed', 'ci.passed'] as const
const issueTypes = ['issue.opened', 'issue.edited', 'issue.closed', 'issue.reopened', 'issue.labeled', 'issue.unlabeled', 'issue.assigned', 'issue.unassigned'] as const
const [messageEvent, editedEvent, deletedEvent, reactionEvent, lifecycleEvent] = eventSchema('github', 'comment').options
/**
 * A new or edited comment's `raw`: the Chat SDK adapter's message, not GitHub's webhook payload.
 * Loose and optional, so a field the adapter drops leaves the event in.
 */
export const GitHubCommentRaw = z.looseObject({
  type: z.enum(['issue_comment', 'review_comment']).optional(),
  comment: z.looseObject({ id: z.number(), body: z.string().optional(), user: z.looseObject({ login: z.string() }).nullable().optional() }).optional(),
  repository: z.looseObject({ name: z.string(), full_name: z.string().optional(), owner: z.looseObject({ login: z.string() }) }).optional(),
  prNumber: z.number().optional(),
  threadType: z.enum(['pr', 'issue']).optional(),
})
const githubFields = { subject: GitHubSubject, raw: GitHubCommentRaw }
const prLifecycle = <T extends string>(type: T) => lifecycleEvent.extend({
  type: z.literal(type), subject: GitHubSubject.extend({ type: z.literal('pull_request') }), raw: GitHubPayload.extend({ pull_request: NativeItem }),
})
const issueLifecycle = <T extends string>(type: T) => lifecycleEvent.extend({
  type: z.literal(type), subject: GitHubSubject.extend({ type: z.literal('issue') }), raw: GitHubPayload.extend({ issue: NativeItem }),
})
const ciLifecycle = <T extends string>(type: T) => lifecycleEvent.extend({
  type: z.literal(type), subject: GitHubSubject.extend({ type: z.literal('pull_request') }),
  raw: z.looseObject({ action: z.string().optional(), workflow_run: z.looseObject({ name: z.string(), path: z.string(), conclusion: z.string(), head_sha: z.string(), html_url: z.string().optional() }) }),
})
export const GitHubEvent = z.discriminatedUnion('type', [
  // A delete comes from GitHub's webhook as is (`missed()`), so its `raw` is the payload.
  messageEvent.extend(githubFields), editedEvent.extend(githubFields), deletedEvent.extend({ subject: GitHubSubject, raw: GitHubPayload }), reactionEvent.extend(githubFields),
  ...prTypes.map(prLifecycle), ...issueTypes.map(issueLifecycle), ...ciTypes.map(ciLifecycle),
])
export type GitHubEvent = z.infer<typeof GitHubEvent>

export type GitHubRepo = SyncUnit<GitHubEvent> | { pulls?: SyncUnit<GitHubEvent>; issues?: SyncUnit<GitHubEvent> }
export type GitHubOptions = {
  /**
   * A Vercel Connect connector (`'github/acme'`): board builds the GitHub adapter.
   * Or your own Chat SDK adapter.
   */
  adapter: Adapter | string
  /**
   * The app's bot user ID, so its own comments never echo back. With a connector,
   * board looks it up from the installation token; set it to skip that call.
   */
  botUserId?: number
  /**
   * Which person on the board a GitHub user is: their actor ID (`vercel:user:u_abc123`), or null
   * for no one. It shows beside them as this sync's word (`person` on their author view), and they
   * stay the GitHub user. The board asks about the author of every event, so keep what you look up.
   */
  person?: PersonOf
}

/**
 * Syncs GitHub with the board: `app` is a Vercel Connect connector
 * (`'github/acme'`) or the options, and `sync` is what each event does, both
 * ways, like `repos({ 'acme/www': 'prs' })`. A board thread never opens an
 * issue: GitHub threads start on GitHub.
 */
export function github(app: string | GitHubOptions, sync: SyncFn<GitHubEvent>): GitHubProvider {
  return new GitHubProvider(typeof app === 'string' ? { adapter: app } : app, sync)
}

/**
 * Routes each event by its repo. Keys are repos (`'owner/repo'`); values are a board channel
 * that PRs and issues are imported `into`, a sync function, or `{ pulls, issues }` to route
 * each its own way. A string imports and sends nothing back: what's said on the board stays
 * there unless a function delivers it. A thread the board syncs in another repo keeps
 * importing.
 */
export function repos(map: Record<string, GitHubRepo>): SyncFn<GitHubEvent> {
  const unit = (value: SyncUnit<GitHubEvent> | undefined) => (typeof value === 'string' ? into(value) : value)
  const routes = new Map<string, SyncFn<GitHubEvent>>()
  for (const [repo, value] of Object.entries(map)) {
    const { pulls, issues } = typeof value === 'object' ? value : { pulls: value, issues: value }
    const [forPulls, forIssues] = [unit(pulls), unit(issues)]
    if (forPulls) routes.set(`${repo}:pulls`, forPulls)
    if (forIssues) routes.set(`${repo}:issues`, forIssues)
  }
  const fn: SyncFn<GitHubEvent> = async (sync) => {
    const route = sync.channel === null ? undefined : routes.get(sync.channel)
    if (route) await route(sync)
    else if (sync.direction === 'in') await sync.import()
  }
  return withRoutes(fn, async (channel) => routes.has(channel))
}

type Detecting = {
  _botUserId: number | null
  logger?: { info(message: string, data?: unknown): void; warn(message: string, data?: unknown): void }
  detectBotUserId(octokit: { graphql?(query: string): Promise<unknown> }): Promise<void>
}

/**
 * A connector's GitHub adapter, finding its own bot user ID. Chat SDK skips detection
 * with Connect's installation token, since REST's `/user` refuses it, and only learns
 * the ID from the first comment it posts, per instance. GraphQL's `viewer` answers with
 * the app's bot user for the same token.
 */
function fromConnector(connector: string, botUserId: number | undefined): Adapter {
  const adapter = createGitHubAdapter({ ...connectGitHubAdapter(connector), ...(botUserId !== undefined ? { botUserId } : {}) })
  const detecting = adapter as unknown as Detecting
  detecting.detectBotUserId = async (octokit) => {
    if (detecting._botUserId !== null || !octokit.graphql) return
    try {
      const { viewer } = (await octokit.graphql('query { viewer { databaseId login } }')) as { viewer?: { databaseId?: number; login?: string } }
      if (typeof viewer?.databaseId !== 'number') return
      detecting._botUserId = viewer.databaseId
      detecting.logger?.info('GitHub bot user ID detected from the GraphQL viewer', { botUserId: viewer.databaseId, login: viewer.login })
    } catch (error) {
      // The adapter still learns it from the first comment it posts.
      detecting.logger?.warn('Could not detect the GitHub bot user ID', { error })
    }
  }
  return adapter as unknown as Adapter
}

export class GitHubProvider extends ChatSyncProvider<GitHubEvent> {

  constructor(given: GitHubOptions, sync: SyncFn<GitHubEvent>) {
    const options = {
      ...given,
      adapter: typeof given.adapter === 'string'
        ? fromConnector(given.adapter, given.botUserId)
        : given.adapter,
    }
    super({
      platform: 'github',
      person: given.person,
      adapter: options.adapter,
      canStartThreads: false,
      // By their login, which an import keeps as their name. Their handle isn't it everywhere: a sync
      // elsewhere's user goes by `<project>/<login>` on the board, which GitHub would read as a team.
      mention: (actor) => actor.id.startsWith('github:user:') ? `@${actor.name}` : null,
      resolveChannel: (key) => Promise.resolve(key),
      // Inline review threads (`owner/repo:12:rc:345`) belong to their PR (`owner/repo:12`).
      groupThread: (thread) => thread.replace(/:rc:[^:]+$/, ''),
      channelOf,
      isRoot: () => false,
      // A PR's or issue's page is its thread; `#issuecomment-…` is a comment in it, and `#discussion_r…`
      // a review comment, which names its review thread only when it's the thread's first: so it's read
      // as a comment in the PR's thread, which knows every comment in its review threads.
      locate(url) {
        const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/(pull|issues)\/(\d+)[^#\s]*(?:#(issuecomment-|discussion_r)(\d+))?$/.exec(url.trim())
        if (!match) return null
        const [, owner, repo, kind, number, anchor, id] = match
        const thread = `${owner}/${repo}:${kind === 'issues' ? 'issue:' : ''}${number}`
        if (anchor === 'discussion_r' && kind !== 'pull') return null
        return { thread, message: anchor ? id! : null }
      },
      // A root's copy is the PR or issue itself: its ID isn't a comment's.
      async url(thread, message) {
        const match = /^([^/]+)\/([^:]+):(issue:)?(\d+)(:rc:\d+)?$/.exec(thread)
        if (!match) return null
        const [, owner, repo, issue, number, review] = match
        const page = `https://github.com/${owner}/${repo}/${issue ? 'issues' : 'pull'}/${number}`
        if (!/^\d+$/.test(message)) return page
        return `${page}#${review ? 'discussion_r' : 'issuecomment-'}${message}`
      },
      async fetchRoot(thread) {
        const match = /^([^/]+)\/([^:]+):(issue:)?(\d+)$/.exec(thread)
        if (!match) throw new Error(`invalid GitHub thread: ${thread}`)
        const [, owner, repo, issue, number] = match
        const client = (options.adapter as Adapter & { octokit: GitHubClient }).octokit.rest
        const { data } = issue
          ? await client.issues.get({ owner: owner!, repo: repo!, issue_number: Number(number) })
          : await client.pulls.get({ owner: owner!, repo: repo!, pull_number: Number(number) })
        return {
          text: `${issue ? 'Issue' : 'PR'} #${data.number}: ${data.title}\n${data.html_url}`,
          raw: issue ? { issue: data } : { pull_request: data },
          author: author(data.user),
          labels: {
            ...tagsOf(data),
            [issue ? 'issue' : 'pr']: `${owner}/${repo}#${data.number}`,
            state: issue ? data.state : data.merged ? 'merged' : data.state === 'closed' ? 'closed' : data.draft ? 'draft' : 'open',
          },
        }
      },
      // GitHub's own markdown, tables and all; Chat SDK's text flattens it.
      markdown(message: ChatMessage) {
        const raw = message.raw as { body?: unknown; comment?: { body?: unknown } } | null
        const body = raw?.comment?.body ?? raw?.body
        return typeof body === 'string' && body.trim() ? body.trim() : markdownOf(message)
      },
      async avatar(message: ChatMessage) {
        const raw = message.raw as { user?: { avatar_url?: unknown }; comment?: { user?: { avatar_url?: unknown } } } | null
        const url = raw?.comment?.user?.avatar_url ?? raw?.user?.avatar_url
        return typeof url === 'string' ? url : null
      },
      context(message: ChatMessage) {
        const raw = message.raw as { path?: string; line?: number; comment?: { path?: string; line?: number } } | null
        const path = raw?.path ?? raw?.comment?.path
        const line = raw?.line ?? raw?.comment?.line
        return path ? (line ? `${path}:${line}` : path) : null
      },
      // Chat SDK's GitHub adapter only handles new comments; edits (Vercel updating its deployment comment) and deletes come through here.
      missed(headers, body) {
        const name = headers.get('x-github-event') ?? ''
        if (name !== 'issue_comment' && name !== 'pull_request_review_comment') return []
        let payload: CommentPayload
        try {
          payload = JSON.parse(body) as CommentPayload
        } catch {
          return []
        }
        if ((payload.action !== 'edited' && payload.action !== 'deleted') || !payload.comment?.id || !payload.repository) return []
        const { comment, repository } = payload
        const adapter = options.adapter as Adapter & CommentParser
        const review = name === 'pull_request_review_comment'
        const number = review ? payload.pull_request?.number : payload.issue?.number
        if (!number) return []
        const type = review ? undefined : payload.issue?.pull_request ? 'pr' : 'issue'
        const threadId = adapter.encodeThreadId({
          owner: repository.owner.login, repo: repository.name, prNumber: number,
          ...(review ? { reviewCommentId: comment.in_reply_to_id ?? comment.id } : { type }),
        })
        const message = review
          ? adapter.parseReviewComment(comment, repository, number, threadId)
          : adapter.parseIssueComment(comment, repository, number, threadId, type)
        // The board's own comments: it made the change, so it already has it.
        if (message.author.isMe) return []
        return payload.action === 'edited'
          ? [{ kind: 'edited', message }]
          : [{ kind: 'deleted', thread: threadId, message: message.id, raw: payload }]
      },
      intercept(key, headers, body): ReceivedEvent[] {
        const name = headers.get('x-github-event') ?? ''
        if (!['pull_request', 'pull_request_review', 'issues', 'workflow_run'].includes(name)) return []
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(body) as Record<string, unknown>
        } catch {
          return []
        }
        const repo = (parsed.repository as { full_name: string }).full_name
        if (name === 'workflow_run') {
          const delivery = headers.get('x-github-delivery') ?? `${name}:${(parsed.workflow_run as { id?: number } | undefined)?.id}`
          return workflowRun(parsed).map((found) => ({
            event: { kind: 'lifecycle', channel: `${key}:${repo}:pulls`, thread: `${key}:${repo}:${found.number}`, author: author(found.user), ...found.lifecycle },
            raw: parsed,
            dedupe: `lifecycle:${delivery}:${found.number}`,
          }))
        }
        const found = itemLifecycle(name, parsed)
        if (!found) return []
        const thread = name === 'issues' ? `${key}:${repo}:issue:${found.number}` : `${key}:${repo}:${found.number}`
        const delivery = headers.get('x-github-delivery') ?? `${name}:${found.lifecycle.type}:${found.number}`
        return [
          {
            event: { kind: 'lifecycle', channel: `${key}:${repo}:${name === 'issues' ? 'issues' : 'pulls'}`, thread, author: author(found.user), ...found.lifecycle },
            raw: parsed,
            dedupe: `lifecycle:${delivery}`,
          },
        ]
      },
      async resolveTarget(target): Promise<ResolvedTarget> {
        // A review thread's comments come in under its PR, so a board thread joins the PR: its replies
        // to review comments still go into their review threads.
        const review = /^([^/]+\/[^:]+:\d+):rc:[^:]+$/.exec(target)
        if (review) throw new Error(`a review thread can't be a target; sync its PR, ${review[1]}`)
        if (!/^[^/]+\/[^:]+(?::(?:issue:)?\d+)?$/.test(target)) throw new Error(`invalid GitHub target: ${target}`)
        const at = target.indexOf(':')
        return { target, channel: at === -1 ? target : channelOf(target), kind: at === -1 ? 'channel' : 'thread' }
      },
    }, sync)
  }

  /**
   * A thread's root is the PR or issue itself, not a comment: its copy has no comment ID
   * (`root:<event>` or `lifecycle:<event>`), so its reactions go on the PR or issue.
   */
  override async react(thread: string, message: string, emoji: string, added: boolean) {
    if (/^\d+$/.test(message)) return super.react(thread, message, emoji, added)
    const match = /^([^/]+)\/([^:]+):(?:issue:)?(\d+)$/.exec(thread)
    if (!match) throw new Error(`invalid GitHub thread: ${thread}`)
    const adapter = (await this.ready()) as Adapter & {
      octokit: GitHubClient
      getOctokitForThread?(owner: string, repo: string): Promise<GitHubClient>
      botUserId?: string
      emojiToGitHubReaction?(emoji: string): string
    }
    // GitHub has eight reactions, and the adapter turns any other emoji into +1. On the PR itself
    // that reads as the bot approving (a review's looking-bunny, a person's shipit), so skip those.
    const content = adapter.emojiToGitHubReaction?.(emoji)
    if (!content || (content === '+1' && emoji !== 'thumbs_up' && emoji !== '+1')) return
    const [, owner, repo, number] = match as unknown as [string, string, string, string]
    // The adapter's own reactions use the thread's installation, which holds outside a webhook request too.
    const client = (await adapter.getOctokitForThread?.(owner, repo)) ?? adapter.octokit
    const reactions = client.rest.reactions
    if (!reactions) throw new Error('GitHub client has no reactions API')
    const where = { owner, repo, issue_number: Number(number) }
    if (added) return void (await reactions.createForIssue({ ...where, content }))
    if (adapter.botUserId === undefined) return
    const { data } = await reactions.listForIssue({ ...where, content, per_page: 100 })
    const own = data.find((reaction) => reaction.content === content && String(reaction.user?.id) === adapter.botUserId)
    if (own) await reactions.deleteForIssue({ ...where, reaction_id: own.id })
  }

  override event(context: SyncContext): GitHubEvent {
    const match = /^([^:]+):(issue:)?(\d+)/.exec(context.event.thread.slice(context.key.length + 1))
    if (!match) throw new Error(`invalid GitHub thread: ${context.event.thread}`)
    const base = envelope(this.platform, context.key, context.event, context.raw ?? {}, context.id)
    return GitHubEvent.parse({
      ...base,
      type: context.event.kind === 'message' ? 'comment' : base.type,
      subject: { type: match[2] ? 'issue' : 'pull_request', repo: match[1], number: Number(match[3]) },
    })
  }
}
