import { createHmac } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createSlackAdapter } from '@chat-adapter/slack'
import { slack } from '../src/sync/slack.ts'
import { channels } from '../src/sync/fn.ts'
import { BOARD_URL, caller, personToken, testBoard } from './harness.ts'

afterEach(() => vi.restoreAllMocks())

type Kept = { id: string; text: string; re: string | null; by: { actor: string } }
type Known = { id: string; handle: string; name: string; avatar: string | null }

/** Slack's own people, as `users.info` answers for them. */
const USERS: Record<string, object> = {
  U_ADA: { id: 'U_ADA', name: 'ada', real_name: 'Ada Lovelace', profile: { display_name: 'ada', real_name: 'Ada Lovelace', image_72: 'https://avatars.test/ada.png' } },
  U_BOB: { id: 'U_BOB', name: 'bob', real_name: 'Bob Kahn', profile: { display_name: 'bob', real_name: 'Bob Kahn', image_72: 'https://avatars.test/bob.png' } },
  U_GRACE: { id: 'U_GRACE', name: 'grace', real_name: 'Grace Hopper', profile: { display_name: 'grace', real_name: 'Grace Hopper', image_72: 'https://avatars.test/grace.png' } },
}

/** An app that posts with no user of its own, as `bots.info` answers for it. */
const BOTS: Record<string, object> = { B_DEPLOYS: { id: 'B_DEPLOYS', name: 'Deploys', icons: { image_72: 'https://avatars.test/deploys.png' } } }
/** A channel a message mentions, as `conversations.info` answers for it. */
const CHANNELS: Record<string, object> = { C_OPS: { id: 'C_OPS', name: 'ops' } }

/**
 * A board that mirrors Slack's C1 as `dev` through the real Slack adapter, with Slack's Web API
 * answering from here. `says` delivers a signed webhook of a message, and answers once the board
 * has answered Slack. `hold` makes Slack slow over one call (`users.info U_ADA`): it answers it
 * only once the hold is released, and `asked` settles when the board first makes it. `calls` is
 * every call Slack got.
 */
function mirrored() {
  const config = { botToken: 'xoxb-test', botUserId: 'U_BOT', signingSecret: 'test-secret' }
  const held = new Map<string, { release: Promise<void>; ask: () => void }>()
  const calls: string[] = []
  const missing = (code: string) => Promise.reject(Object.assign(new Error(code), { data: { error: code } }))
  vi.spyOn(Object.getPrototypeOf(createSlackAdapter(config).webClient), 'apiCall').mockImplementation(async (method: unknown, options: unknown) => {
    const given = (options ?? {}) as { user?: string; bot?: string; channel?: string }
    const call = [String(method), given.user ?? given.bot ?? given.channel].filter(Boolean).join(' ')
    calls.push(call)
    const hold = held.get(call)
    if (hold) {
      hold.ask()
      await hold.release
    }
    if (method === 'users.info') return USERS[given.user ?? ''] ? { ok: true, user: USERS[given.user!] } : missing('user_not_found')
    if (method === 'bots.info') return BOTS[given.bot ?? ''] ? { ok: true, bot: BOTS[given.bot!] } : missing('bot_not_found')
    if (method === 'conversations.info') return CHANNELS[given.channel ?? ''] ? { ok: true, channel: CHANNELS[given.channel!] } : missing('channel_not_found')
    if (method === 'auth.test') return { ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T1' }
    if (method === 'conversations.replies') return { ok: true, messages: [] }
    throw new Error(`Unexpected Slack API call: ${method}`)
  })
  const board = testBoard({ sync: { slack: slack({ adapter: createSlackAdapter(config) }, channels({ C1: 'dev' })) } })
  const says = async (user: string, ts: string, text: string, more: Record<string, unknown> = {}) => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const body = JSON.stringify({
      type: 'event_callback', team_id: 'T1', event_id: `Ev${ts}`,
      event: { type: 'message', channel: 'C1', channel_type: 'channel', team: 'T1', ...(user ? { user } : {}), ts, text, ...more },
    })
    const signature = createHmac('sha256', 'test-secret').update(`v0:${timestamp}:${body}`).digest('hex')
    const response = await board.fetch(new Request(`${BOARD_URL}/webhooks/slack`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${signature}` } }))
    expect(response.status).toBe(200)
  }
  const hold = (call: string) => {
    let release!: () => void
    let ask!: () => void
    const asked = new Promise<void>((resolve) => (ask = resolve))
    held.set(call, { release: new Promise<void>((resolve) => (release = resolve)), ask })
    return { asked, release }
  }
  return { board, says, hold, calls }
}

const julianOn = async (fetch: (request: Request) => Promise<Response>) => caller(fetch, await personToken('julian'), {})
const thread = async (call: Awaited<ReturnType<typeof julianOn>>) => {
  const [root] = (await call('GET', '/messages?channel=dev')).body.messages as Kept[]
  if (!root) return []
  const replies = (await call('GET', `/messages/${root.id}`)).body.replies as Kept[]
  return [root, ...replies].map((kept) => kept.text)
}

// A message that mentions someone takes Slack longer to describe than a quick reply sent after it.
it("keeps a Slack thread in the order Slack sent it, though Slack is slow to say who an earlier message's people are", async () => {
  const { board, says, hold } = mirrored()
  const julian = await julianOn(board.fetch)
  await says('U_ADA', '100.1', 'some game concepts')
  await vi.waitFor(async () => expect(await thread(julian)).toEqual(['some game concepts']))

  const grace = hold('users.info U_GRACE')
  const first = says('U_ADA', '100.2', '<@U_GRACE> another one is setting it up', { thread_ts: '100.1' })
  await grace.asked
  // Sent after it, with no one Slack is slow about: answered while Slack has yet to say who Grace is.
  await says('U_BOB', '100.3', 'nice', { thread_ts: '100.1' })
  grace.release()
  await first

  await vi.waitFor(async () => expect(await thread(julian)).toHaveLength(3))
  expect(await thread(julian)).toEqual(['some game concepts', '@[slack:user:U_GRACE] another one is setting it up', 'nice'])
})

// Slack unfurls a link a moment after the message, and the adapter would wait two seconds for that before it read the message on.
it('keeps a message with a link ahead of a reply sent after it', async () => {
  const { board, says, hold } = mirrored()
  const julian = await julianOn(board.fetch)
  await says('U_BOB', '150.1', 'what broke?')
  await vi.waitFor(async () => expect(await thread(julian)).toEqual(['what broke?']))

  // Slack says who Ada is as soon as it's asked: the board has her message by then, whatever it still does with it.
  const ada = hold('users.info U_ADA')
  const first = says('U_ADA', '150.2', 'this: <https://example.com/incident>', { thread_ts: '150.1' })
  await ada.asked
  ada.release()
  await says('U_BOB', '150.3', 'on it', { thread_ts: '150.1' })
  await first

  await vi.waitFor(async () => expect(await thread(julian)).toHaveLength(3))
  expect(await thread(julian)).toEqual(['what broke?', 'this: <https://example.com/incident>', 'on it'])
})

it('answers a webhook before Slack has said who or what anything in it is, and still names them on the board', async () => {
  const { board, says, hold, calls } = mirrored()
  const julian = await julianOn(board.fetch)
  const slow = ['users.info U_ADA', 'users.info U_GRACE', 'conversations.info C_OPS', 'bots.info B_DEPLOYS'].map(hold)
  // Slack is answered while it has yet to say who wrote, whom they mention, what a channel is called, and what an app is.
  await says('U_ADA', '200.1', 'over to <@U_GRACE> in <#C_OPS>')
  await says('', '200.2', 'deployed', { subtype: 'bot_message', bot_id: 'B_DEPLOYS' })
  for (const call of slow) call.release()

  await vi.waitFor(async () => expect((await julian('GET', '/messages?channel=dev')).body.messages).toHaveLength(2))
  const kept = (await julian('GET', '/messages?channel=dev')).body.messages as Kept[]
  const [deployed, handed] = kept.map((message) => message.text).sort()
  expect(deployed).toBe('deployed')
  // The channel by its name, however the adapter writes one, and nothing left of the mark that stood for it.
  expect(handed).toMatch(/^over to @\[slack:user:U_GRACE\] in #ops\b[ -~]*$/)
  const known = (await julian('GET', '/actors')).body.actors as Known[]
  expect(known.find((actor) => actor.id === 'slack:user:U_ADA')).toMatchObject({ handle: 'ada', name: 'Ada Lovelace', avatar: 'https://avatars.test/ada.png' })
  expect(known.find((actor) => actor.id === 'slack:user:U_GRACE')).toMatchObject({ handle: 'grace', name: 'Grace Hopper', avatar: 'https://avatars.test/grace.png' })
  expect(known.find((actor) => actor.id === 'slack:user:B_DEPLOYS')).toMatchObject({ name: 'Deploys', avatar: 'https://avatars.test/deploys.png' })
  // Each was asked: the holds above held something.
  expect(calls).toEqual(expect.arrayContaining(['users.info U_ADA', 'users.info U_GRACE', 'conversations.info C_OPS', 'bots.info B_DEPLOYS']))
})

it('asks Slack about each user once for a message, not once for their name and again for their picture', async () => {
  const { board, says, calls } = mirrored()
  const julian = await julianOn(board.fetch)
  await says('U_ADA', '300.1', 'over to <@U_GRACE>')
  await vi.waitFor(async () => expect(await thread(julian)).toEqual(['over to @[slack:user:U_GRACE]']))
  expect(calls.filter((call) => call.startsWith('users.info')).sort()).toEqual(['users.info U_ADA', 'users.info U_GRACE'])
})
