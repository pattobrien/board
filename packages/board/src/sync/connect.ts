// `@vercel/board/sync-connect`: a Vercel Connect connector's events, as Connect forwards them, onto a board.
import { z } from 'zod'
import type { ExternalAuthor, ExternalEvent, ExternalFile } from '../contract/external.ts'
import { HttpError, unauthorized } from '../server/errors.ts'
import { ownProjectId } from '../server/identity.ts'
import { vercelClaims } from '../server/tokens.ts'
import { envelope, eventSchema, type ProviderEvent } from './events.ts'
import type { SyncFn } from './fn.ts'
import { SyncProvider, type Receive, type ResolvedTarget, type SyncContext } from './provider.ts'

/**
 * An event as Connect forwarded it: the connector it came through, what Connect made of it, and
 * its body as the service sent it.
 */
export const ConnectDelivery = z.object({
  connector: z.string().min(1),
  /** The service the connector is for, as Connect names it: `jira`. */
  service: z.string().min(1),
  /** The event's type as its service names it (`jira:issue_created`), or the service's name for one Connect couldn't name. */
  name: z.string().min(1),
  /** The service's own ID for the event, or a hash of its body for one Connect couldn't tell apart. */
  id: z.string().min(1),
  contentType: z.string().min(1),
  body: z.string(),
})
export type ConnectDelivery = z.infer<typeof ConnectDelivery>

const eventOf = (platform: string) => {
  const delivered = { name: z.string().min(1), raw: ConnectDelivery.nullable() }
  const [message, edited, deleted, reaction, lifecycle] = eventSchema(platform, 'event').options
  return z.discriminatedUnion('kind', [message.extend(delivered), edited.extend(delivered), deleted.extend(delivered), reaction.extend(delivered), lifecycle.extend(delivered)])
}
/**
 * A connector's event on its way in: `name` is its type as its service names it
 * (`jira:issue_created`), and `raw` the delivery, with its body as sent. `raw` is null for one too
 * big for the board's inbox to keep. It is a `message` unless a `read` made something else of it.
 */
export type ConnectEvent = z.infer<ReturnType<typeof eventOf>>

/**
 * What a connector's event is on the board: the events it lands as, in order, and none for one
 * that isn't the board's to show. `channel` is the connector's channel, which each event names,
 * and which a thread's ID starts with (`${channel}:${issue.id}`), so no two connectors share a
 * thread. It is where a service says which of its events are about the same thing, who did each,
 * and what a message says of it.
 */
export type ConnectReader = (delivery: ConnectDelivery, channel: string) => ExternalEvent[]

// A reader for each service whose events a connector's default lands as threads.
export { githubEvents } from './github-events.ts'
export { linearEvents } from './linear-events.ts'

export type ConnectOptions = {
  /**
   * Whether each event's message carries the event, as its service sent it, as a file:
   * `event.json`, or `event.txt` for a body that isn't JSON. Without it, nothing of an event's
   * body lands unless the sync function writes it. It is of the message `connector()` makes
   * itself: with `read`, what lands is the reader's to say.
   */
  raw?: boolean
  /**
   * What each event is on the board, for a service whose events you know: `jiraEvents` from
   * `@vercel/board/sync-jira` keeps each issue in one thread. Without it, each event is a message
   * in a thread of its own, by the connector.
   */
  read?: ConnectReader
  /**
   * The platform a reader's authors are users of (`jira`), when the connector's name doesn't start
   * with it. Without it, it is the connector's service by its name: `jira` for `jira/acme`.
   */
  platform?: string
}

/** The headers Connect names an event with, beside the body it forwards: the service's ID for it, and its type. */
const EVENT_ID = 'x-trigger-event-id'
const EVENT_TYPE = 'x-trigger-event-type'

/** An ID the board can key a message by: the service's own when it is short, or a hash of it. */
const ID_MAX = 128
const NAME_MAX = 200
/** What a board keeps of a platform's ID for a channel or a thread. */
const TARGET_MAX = 300
/** A connector's name is its events' author's on the board, and a board keeps a name of up to 128 characters. */
const CONNECTOR_MAX = 128

async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * What a delivery's event after its first is kept under: a hash of the delivery's ID and the
 * event's place in it. Not `evt:1`, which is an ID a service can give another delivery, and that
 * one would be dropped as this one sent again. The place after the hash keeps it apart from the
 * bare hash a delivery with no ID is kept under.
 */
const laterId = async (id: string, part: number): Promise<string> => `${await hashOf(`${id}\n${part}`)}:${part}`

/** A header's value, when it says something. */
const said = (request: Request, name: string): string | null => request.headers.get(name)?.trim() || null

/** The service a connector is for, by its name: `jira` for `jira/acme`, which is how Connect names one. */
const serviceOf = (connector: string) => connector.split('/')[0] || connector

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'connector'

/**
 * What Connect vouches for when it forwards a trigger: its destination project's own token, which
 * names the connector the event came through. One made out to another project, another
 * environment, or another connector is refused, and so is every request where this deployment
 * can't tell its own project and environment.
 */
async function forwardedBy(request: Request, connector: string): Promise<{ service: string }> {
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
  if (!token) throw unauthorized('no token: Vercel Connect forwards a trigger with one')
  const claims = await vercelClaims(token)
  const project = await ownProjectId()
  const environment = process.env.VERCEL_TARGET_ENV || process.env.VERCEL_ENV
  if (!project || !environment) throw unauthorized("this deployment can't tell its own project and environment, so it takes no trigger")
  if (claims.project_id !== project || claims.environment !== environment) throw unauthorized("a token for another project or environment than this deployment's")
  const trigger = (claims.trigger ?? null) as { uid?: unknown; projectUid?: unknown; service?: unknown } | null
  if (!trigger || (trigger.uid !== connector && trigger.projectUid !== connector)) throw unauthorized(`not a trigger of ${connector}`)
  return { service: typeof trigger.service === 'string' && trigger.service !== '' ? trigger.service : serviceOf(connector) }
}

/**
 * Brings a Vercel Connect connector's events onto the board: `connector` is its name (`jira/acme`),
 * and `sync` what each event does. Connect verifies each event with its service and forwards it
 * here. An event's text is its type (`jira:issue_created`) and nothing of its body: a function of
 * your own reads the body at `sync.event.raw.body` and writes what lands, and `raw: true` attaches
 * the event to its message as a file. `read` says what each event is on the board in their place:
 * its thread, who did it, and what it says. Nothing goes back: a connector's events only come in.
 */
export function connector(name: string, sync: SyncFn<ConnectEvent>, options: ConnectOptions = {}): ConnectProvider {
  return new ConnectProvider(name, sync, options)
}

/**
 * `E` is the event its sync function is handed: `ConnectEvent`, unless a provider of one service
 * builds its own in `event`, as `JiraProvider` does.
 */
export class ConnectProvider<E extends ProviderEvent = ConnectEvent> extends SyncProvider<E> {
  readonly connector: string
  /** Whether an event's message carries the event as a file: `ConnectOptions.raw`. */
  readonly raw: boolean
  /** What each event is on the board, when the connector's service says: `ConnectOptions.read`. */
  private readonly reader: ConnectReader | null
  private readonly schema: ReturnType<typeof eventOf>

  constructor(connector: string, sync: SyncFn<E>, options: ConnectOptions = {}) {
    if (typeof connector !== 'string' || connector === '') throw new Error("connector() needs a Vercel Connect connector's name, like jira/acme")
    if (connector.length > CONNECTOR_MAX) throw new Error(`connector() takes a connector's name of up to ${CONNECTOR_MAX} characters: this one has ${connector.length}`)
    super({ platform: (options.platform ?? serviceOf(connector)).slice(0, 64) }, sync)
    this.connector = connector
    this.raw = options.raw === true
    this.reader = options.read ?? null
    this.schema = eventOf(this.platform)
  }

  async receive(key: string, request: Request, emit: Receive): Promise<Response> {
    // Nothing of the body is read before Connect's token is verified.
    let service: string
    try {
      ;({ service } = await this.forwarded(request))
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) return new Response(error.message, { status: 401 })
      throw error
    }
    const body = await request.text()
    const given = said(request, EVENT_ID)
    const id = given !== null && given.length <= ID_MAX ? given : await hashOf(given ?? body)
    const name = (said(request, EVENT_TYPE) ?? service).slice(0, NAME_MAX)
    const contentType = (said(request, 'content-type') ?? 'application/octet-stream').slice(0, 255)
    const delivery: ConnectDelivery = { connector: this.connector, service, name, id, contentType, body }
    const channel = `${key}:${this.connector}`
    // One delivery can be more than one event, as a comment is its issue and itself: each is kept
    // once, the first under the delivery's ID. One that is none is taken and dropped: its service
    // has nothing to send again.
    const events = this.reader ? this.reader(delivery, channel) : [await this.message(key, channel, delivery)]
    for (const [part, event] of events.entries()) await emit({ dedupe: part === 0 ? id : await laterId(id, part), raw: delivery, event })
    return new Response(null, { status: 200 })
  }

  /** An event nobody reads for the board: a message in a thread of its own, since only its service knows what it is about. */
  private async message(key: string, channel: string, delivery: ConnectDelivery): Promise<ExternalEvent> {
    // One whose ID doesn't fit beside the connector's name goes by a hash of both, so no two share a thread.
    const thread = `${channel}:${delivery.id}`
    return {
      kind: 'message',
      channel,
      thread: thread.length <= TARGET_MAX ? thread : `${key}:${await hashOf(thread)}`,
      subthread: null,
      message: delivery.id,
      isRoot: true,
      // The event's type, and nothing of its body: what a message says of it is its function's to write.
      text: delivery.name,
      context: null,
      author: this.author(),
      // An event with no body has nothing to attach.
      ...(this.raw && delivery.body !== '' ? { files: [fileOf(delivery)] } : {}),
    }
  }

  /**
   * Who vouches for a request, and the service the connector is for. Here it is Connect, by its
   * destination project's token. A host that takes Connect's events another way, and checked
   * them before they got here, says so in its place.
   */
  protected forwarded(request: Request): Promise<{ service: string }> {
    return forwardedBy(request, this.connector)
  }

  /** Who a connector's events are by: the connector itself, since only its service knows who did what. */
  private author(): ExternalAuthor {
    const name = this.connector.slice(this.connector.indexOf('/') + 1)
    // Its handle is its own part of the name, as a person's is on their platform: Vercel's board shows it under the service, so `jira/acme`.
    return { id: `${this.platform}:user:${slug(name)}`, handle: slug(name), name: this.connector, avatar: null, isBot: true }
  }

  /** The event's body, as the inbox kept it: the file a message of this connector's carries. */
  override async fetchFile(_file: ExternalFile, raw?: unknown): Promise<Uint8Array | null> {
    const delivery = ConnectDelivery.safeParse(raw)
    return delivery.success ? new TextEncoder().encode(delivery.data.body) : null
  }

  override inboxChannel(key: string): string {
    return `${key}:${this.connector}`
  }

  async resolveChannel(name: string): Promise<string> {
    return name
  }

  async resolveTarget(): Promise<ResolvedTarget> {
    throw new Error("A connector's events only come in: a board thread syncs to none")
  }

  async post(): Promise<never> {
    throw new Error("A connector's events only come in: nothing is sent back")
  }

  /** Nobody's told what a middleware responded to an import it dropped: a connector's events only come in. */
  override async respond(): Promise<void> {}

  override event(context: SyncContext): E {
    // An inbox may keep an event without a delivery too big for it: its own message's text is still its type.
    const kept = ConnectDelivery.safeParse(context.raw)
    const raw = kept.success ? kept.data : null
    const name = raw?.name ?? (context.event.kind === 'message' && !this.reader ? context.event.text : this.platform)
    const base = envelope(this.platform, context.key, context.event, raw, context.id)
    // A provider whose `E` isn't `ConnectEvent` builds its own.
    return this.schema.parse({ ...base, type: context.event.kind === 'message' ? 'event' : base.type, name }) as unknown as E
  }
}

/** The event's body as a file, of the type it was sent as: `event.json` for JSON, as nearly every service sends, and `event.txt` for anything else. */
function fileOf({ contentType, body }: ConnectDelivery): ExternalFile {
  const type = contentType.split(';')[0]!.trim().toLowerCase()
  return {
    type: 'file',
    name: /^application\/(?:[\w.-]+\+)?json$/.test(type) ? 'event.json' : 'event.txt',
    mimeType: type,
    size: new TextEncoder().encode(body).byteLength,
  }
}
