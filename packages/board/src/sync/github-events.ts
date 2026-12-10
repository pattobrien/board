// What GitHub's webhooks are on the board, read from the webhook alone: no adapter, no token, and
// nothing asked of GitHub. `github()` reads PRs, reviews, issues, and CI with it, and
// `githubEvents` is the whole of it for `connector()`.
import { slug, tagOf } from './tags.ts'
import type { ExternalAuthor, ExternalEvent } from '../contract/external.ts'
import type { ConnectDelivery } from './connect.ts'

export type User = { login?: string; id?: number; type?: string; avatar_url?: string }

export const author = (user: User | undefined): ExternalAuthor => ({
  id: `github:user:${user?.id ?? 'unknown'}`,
  handle: user?.login ?? 'unknown',
  name: user?.login ?? 'unknown',
  avatar: user?.avatar_url ?? null,
  isBot: user?.type === 'Bot',
})


type Label = { name?: string }
export type Item = { labels?: Label[]; assignees?: User[] }

/** A PR's or issue's current labels and assignees, as board labels. */
export function tagsOf(item: Item): Record<string, string> {
  const tags = [
    ...(item.labels ?? []).map((label) => tagOf('tag', label.name)),
    ...(item.assignees ?? []).map((user) => tagOf('assignee', user.login)),
  ]
  return Object.fromEntries(tags.filter((tag) => tag !== null))
}

/** Actions that change only labels and assignees, which every PR and issue event reconciles. */
const TAG_ACTIONS = ['labeled', 'unlabeled', 'assigned', 'unassigned']

/**
 * The label key prefixes the mirror owns on a GitHub root: keys under them that GitHub doesn't have are unset.
 * A prefix is owned only when the payload carries its array, so a trimmed payload doesn't unset every key.
 */
export function ownedBy(item: Item): string[] {
  return [...(Array.isArray(item.labels) ? ['tag.'] : []), ...(Array.isArray(item.assignees) ? ['assignee.'] : [])]
}

type Lifecycle = Omit<Extract<ExternalEvent, { kind: 'lifecycle' }>, 'kind' | 'channel' | 'thread' | 'author'>

/** Maps a raw `pull_request`, `pull_request_review`, or `issues` webhook to a lifecycle event. */
export function lifecycle(name: string, body: Record<string, unknown>): { lifecycle: Lifecycle; number: number; user: User } | null {
  const action = String(body.action ?? '')
  const sender = body.sender as User | undefined
  if (name === 'pull_request') {
    const pr = body.pull_request as { number: number; title: string; html_url: string; draft?: boolean; merged?: boolean; head?: { sha?: string } }
    // The commit the PR is at, so a watcher can tell which commit it judged and notice when that's no longer it.
    const sha = pr.head?.sha
    const head: Record<string, string> = sha ? { head: sha } : {}
    const pr_label = { pr: `${(body.repository as { full_name: string }).full_name}#${pr.number}`, ...head }
    const base = { title: `PR #${pr.number}: ${pr.title}`, url: pr.html_url, unset: [] as string[] }
    if (TAG_ACTIONS.includes(action))
      return { number: pr.number, user: sender ?? {}, lifecycle: { ...base, type: `pr.${action}`, labels: {}, reply: null, createRoot: false } }
    switch (action) {
      case 'opened':
        return {
          number: pr.number,
          user: sender ?? {},
          lifecycle: { ...base, type: 'pr.opened', labels: { ...pr_label, state: pr.draft ? 'draft' : 'open' }, reply: null, createRoot: true },
        }
      // A new title is the root's; an edit to only the description isn't on the board.
      case 'edited':
        if (!(body.changes as { title?: unknown } | undefined)?.title) return null
        return { number: pr.number, user: sender ?? {}, lifecycle: { ...base, type: 'pr.edited', labels: {}, reply: null, createRoot: false, retitled: true } }
      // New commits: only `head` changes, with no reply, since GitHub's own timeline already lists the pushes.
      case 'synchronize':
        if (!sha) return null
        // The last commit's CI results aren't this one's.
        return { number: pr.number, user: sender ?? {}, lifecycle: { ...base, type: 'pr.synchronized', labels: head, reply: null, createRoot: false, owns: [ciPrefix((body.repository as { id: number }).id, pr.number)] } }
      case 'ready_for_review':
        return { number: pr.number, user: sender ?? {}, lifecycle: { ...base, type: 'pr.ready', labels: { ...pr_label, state: 'open' }, reply: null, createRoot: true } }
      case 'converted_to_draft':
        return { number: pr.number, user: sender ?? {}, lifecycle: { ...base, type: 'pr.draft', labels: { state: 'draft' }, reply: null, createRoot: false } }
      case 'reopened':
        return {
          number: pr.number,
          user: sender ?? {},
          // A draft closed and reopened is still a draft.
          lifecycle: { ...base, type: 'pr.reopened', labels: { ...pr_label, state: pr.draft ? 'draft' : 'open' }, reply: `reopened by ${sender?.login ?? 'someone'}`, createRoot: true },
        }
      case 'closed':
        return {
          number: pr.number,
          user: sender ?? {},
          lifecycle: {
            ...base,
            type: 'pr.closed',
            labels: { state: pr.merged ? 'merged' : 'closed' },
            reply: `${pr.merged ? 'merged' : 'closed'} by ${sender?.login ?? 'someone'}`,
            createRoot: false,
          },
        }
      default:
        return null
    }
  }
  if (name === 'pull_request_review') {
    const pr = body.pull_request as { number: number; title: string; html_url: string }
    const review = body.review as { state?: string; body?: string | null }
    const base = { title: `PR #${pr.number}: ${pr.title}`, url: pr.html_url, createRoot: false }
    if (action === 'dismissed')
      return { number: pr.number, user: sender ?? {}, lifecycle: { ...base, type: 'review.dismissed', labels: {}, unset: ['review'], reply: null } }
    if (action !== 'submitted') return null
    const state = String(review.state ?? '').toLowerCase()
    const verdict = state === 'approved' ? 'approved' : state === 'changes_requested' ? 'changes requested' : null
    const text = [verdict ? `${verdict} by ${sender?.login ?? 'someone'}` : null, review.body || null].filter(Boolean).join('\n\n')
    if (!text) return null
    return {
      number: pr.number,
      user: sender ?? {},
      lifecycle: {
        ...base,
        type: 'review.submitted',
        labels: verdict ? { review: state } : {},
        unset: [],
        reply: text,
      },
    }
  }
  if (name === 'issues') {
    const issue = body.issue as { number: number; title: string; html_url: string }
    const label = { issue: `${(body.repository as { full_name: string }).full_name}#${issue.number}` }
    const base = { title: `Issue #${issue.number}: ${issue.title}`, url: issue.html_url, unset: [] as string[] }
    if (TAG_ACTIONS.includes(action))
      return { number: issue.number, user: sender ?? {}, lifecycle: { ...base, type: `issue.${action}`, labels: {}, reply: null, createRoot: false } }
    if (action === 'opened')
      return { number: issue.number, user: sender ?? {}, lifecycle: { ...base, type: 'issue.opened', labels: { ...label, state: 'open' }, reply: null, createRoot: true } }
    if (action === 'edited' && (body.changes as { title?: unknown } | undefined)?.title)
      return { number: issue.number, user: sender ?? {}, lifecycle: { ...base, type: 'issue.edited', labels: {}, reply: null, createRoot: false, retitled: true } }
    if (action === 'closed')
      return { number: issue.number, user: sender ?? {}, lifecycle: { ...base, type: 'issue.closed', labels: { state: 'closed' }, reply: `closed by ${sender?.login ?? 'someone'}`, createRoot: false } }
    if (action === 'reopened')
      return { number: issue.number, user: sender ?? {}, lifecycle: { ...base, type: 'issue.reopened', labels: { ...label, state: 'open' }, reply: `reopened by ${sender?.login ?? 'someone'}`, createRoot: true } }
  }
  return null
}

/**
 * A PR's CI labels, `ci.<repo ID>-<number>.`: a board thread can join several PRs, even in other
 * repos, and each PR's results and pushes touch only its own. Two numbers keep it short and
 * unambiguous, where a repo's name can be long and hold the separators.
 */
const ciPrefix = (repo: number, number: number) => `ci.${repo}-${number}.`

/** Conclusions that mean a workflow failed. `cancelled` usually means a newer push superseded it. */
const FAILED = ['failure', 'timed_out', 'startup_failure']
/** Who CI results are posted as: GitHub Actions' bot, so they don't read as the person who pushed. */
const ACTIONS: User = { login: 'github-actions[bot]', id: 41898282, type: 'Bot' }

type WorkflowRun = {
  name?: string
  /** `.github/workflows/check.yml`: unique in its repo, where two workflows' names needn't be. */
  path?: string
  conclusion?: string | null
  head_sha?: string
  html_url?: string
  pull_requests?: { number: number; head?: { sha?: string } }[]
}

/**
 * Maps a completed `workflow_run` to a lifecycle event on each PR it ran for, at the commit the PR
 * is at: a failure replies and sets `ci.<repo ID>-<number>.<workflow file>=<conclusion>`, a pass unsets it. A fork's PRs
 * aren't in `pull_requests`, so their runs reach no thread.
 */
export function workflowRun(body: Record<string, unknown>): { lifecycle: Lifecycle; number: number; user: User }[] {
  if (body.action !== 'completed') return []
  const run = body.workflow_run as WorkflowRun | undefined
  const { full_name: repo, id } = (body.repository ?? {}) as { full_name?: string; id?: number }
  if (!run?.name || !run.path || !run.head_sha || !run.conclusion || !repo || typeof id !== 'number') return []
  const file = run.path.slice(run.path.lastIndexOf('/') + 1).replace(/\.ya?ml$/, '')
  if (!slug(file)) return []
  const failed = FAILED.includes(run.conclusion)
  if (!failed && run.conclusion !== 'success') return []
  return (run.pull_requests ?? [])
    .filter((pr) => pr.head?.sha === run.head_sha)
    .map((pr) => {
      const key = `${ciPrefix(id, pr.number)}${slug(file)}`.slice(0, 64)
      const verdict = run.conclusion === 'failure' ? 'failed' : run.conclusion!.replace('_', ' ')
      return {
        number: pr.number,
        user: ACTIONS,
        lifecycle: {
          type: failed ? 'ci.failed' : 'ci.passed',
          title: `PR #${pr.number}`,
          url: `https://github.com/${repo}/pull/${pr.number}`,
          labels: failed ? { [key]: run.conclusion! } : {},
          unset: failed ? [] : [key],
          reply: failed ? `${run.name} ${verdict} on ${repo.slice(repo.indexOf('/') + 1)}#${pr.number} at ${run.head_sha!.slice(0, 7)}${run.html_url ? `: ${run.html_url}` : ''}` : null,
          createRoot: false,
        },
      }
    })
}

type Repo = { id?: number; full_name?: string }
type Comment = { id?: number; body?: string | null; user?: User; path?: string; line?: number | null }
/** A PR or an issue as a webhook carries it: under `pull_request`, or under `issue`, which is the PR itself for a comment on a PR. */
type Subject = Item & {
  number?: number
  title?: string
  html_url?: string
  user?: User
  state?: string
  draft?: boolean
  merged?: boolean
  /** Set on a merged PR where GitHub sends no `merged`: on a webhook's PR, and under `pull_request` on a PR's issue. */
  merged_at?: string | null
  pull_request?: { merged_at?: string | null }
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** GitHub's webhook, as a connector's delivery kept it: nothing for a body that isn't one. */
function payloadOf(body: string): Record<string, unknown> {
  try {
    const payload: unknown = JSON.parse(body)
    return isObject(payload) ? payload : {}
  } catch {
    return {}
  }
}

/** A PR's, a review's, or an issue's webhook as a lifecycle event, with the labels and assignees it carries reconciled. */
export function itemLifecycle(name: string, body: Record<string, unknown>): { lifecycle: Lifecycle; number: number; user: User } | null {
  const found = lifecycle(name, body)
  if (!found) return null
  // Every PR and issue event carries all of its labels and assignees, so each one reconciles whichever it has.
  const item = (body.pull_request ?? body.issue) as Item | undefined
  if (item) Object.assign(found.lifecycle, { labels: { ...tagsOf(item), ...found.lifecycle.labels }, owns: [...ownedBy(item), ...(found.lifecycle.owns ?? [])] })
  return found
}

/**
 * The PR or issue a comment is on, as the comment's webhook says it: the root of a thread the
 * board doesn't have yet, and what its labels are now for one it has.
 */
function commentedOn(subject: Subject & { number: number }, pull: boolean, repo: string): Lifecycle {
  const merged = subject.merged ?? Boolean(subject.merged_at ?? subject.pull_request?.merged_at)
  const state = subject.state === 'closed' ? (pull && merged ? 'merged' : 'closed') : pull && subject.draft ? 'draft' : 'open'
  return {
    type: pull ? 'pr.commented' : 'issue.commented',
    title: `${pull ? 'PR' : 'Issue'} #${subject.number}: ${subject.title ?? ''}`.trim(),
    url: subject.html_url ?? `https://github.com/${repo}/${pull ? 'pull' : 'issues'}/${subject.number}`,
    labels: { ...tagsOf(subject), [pull ? 'pr' : 'issue']: `${repo}#${subject.number}`, state },
    unset: [],
    owns: ownedBy(subject),
    reply: null,
    createRoot: true,
  }
}

/**
 * What a GitHub webhook is on the board, for `connector()`'s `read`: each PR and each issue a
 * thread, opened by whichever of its events comes first, with its comments, its reviews, and its
 * changes as replies, by whoever did them on GitHub. It reads the webhook alone, so it asks GitHub
 * nothing and needs no token. An event about no PR or issue (a push, a star) is none.
 */
export function githubEvents(delivery: ConnectDelivery, channel: string): ExternalEvent[] {
  const body = payloadOf(delivery.body)
  const repo = body.repository as Repo | undefined
  if (typeof repo?.id !== 'number' || !repo.full_name) return []
  // A thread goes by its repo's ID and its number there, which PRs and issues share. So a repo
  // that is renamed keeps its threads, and one that takes its old name gets none of them.
  const at = (number: number) => ({ channel, thread: `${channel}:${repo.id}:${number}` })
  switch (delivery.name) {
    case 'pull_request':
    case 'pull_request_review':
    case 'issues': {
      if (!isObject(delivery.name === 'issues' ? body.issue : body.pull_request)) return []
      const found = itemLifecycle(delivery.name, body)
      return found ? [{ kind: 'lifecycle', ...at(found.number), author: author(found.user), ...found.lifecycle }] : []
    }
    case 'workflow_run':
      return workflowRun(body).map((found) => ({ kind: 'lifecycle', ...at(found.number), author: author(found.user), ...found.lifecycle }))
    case 'issue_comment':
    case 'pull_request_review_comment': {
      const review = delivery.name === 'pull_request_review_comment'
      const comment = body.comment as Comment | undefined
      const subject = (review ? body.pull_request : body.issue) as Subject | undefined
      if (typeof comment?.id !== 'number' || typeof subject?.number !== 'number') return []
      const where = { ...at(subject.number), subthread: null }
      const message = String(comment.id)
      const text = typeof comment.body === 'string' ? comment.body.trim() : ''
      switch (body.action) {
        case 'created':
          if (!text) return []
          return [
            // A PR or issue that opened before its events came here gets its root from what the comment says of it.
            { kind: 'lifecycle', ...at(subject.number), author: author(subject.user), ...commentedOn({ ...subject, number: subject.number }, review || isObject(subject.pull_request), repo.full_name) },
            // A comment on a line of code says which.
            { kind: 'message', ...where, message, isRoot: false, text, context: review && comment.path ? (comment.line ? `${comment.path}:${comment.line}` : comment.path) : null, author: author(comment.user) },
          ]
        case 'edited':
          return text ? [{ kind: 'edited', ...where, message, text, author: author(comment.user) }] : []
        case 'deleted':
          return [{ kind: 'deleted', ...where, message }]
        default:
          return []
      }
    }
    default:
      return []
  }
}
