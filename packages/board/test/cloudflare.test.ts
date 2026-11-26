import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { http } from '../src/backend-http/index.ts'
import type { ConformanceReport } from '../src/conformance/index.ts'
import { board } from '../src/server/index.ts'
import { CLI, tmp } from './cli-harness.ts'

const FIXTURE = join(import.meta.dirname, 'cloudflare')
const BIN = join(import.meta.dirname, '../node_modules/.bin')
const ISSUER = 'http://local.board.test'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))))
    })
  })

function run(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

const clean = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX|GROK|PI_|AI_AGENT|BOARD|VERCEL|ACTIONS_ID_TOKEN|CLOUDFLARE|WRANGLER)/.test(key)),
)

async function workerd() {
  const home = await tmp('cloudflare-')
  const state = join(home, 'state')
  const port = await freePort()
  const url = `http://127.0.0.1:${port}/api/board`
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'local', alg: 'ES256' }] })
  const signed = (audience: string) =>
    new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'local' }).setIssuer(ISSUER).setAudience(audience).setSubject('fixture').setIssuedAt().setExpirationTime('1h').sign(privateKey)
  const token = await signed(url)
  const watchedUrl = `http://127.0.0.1:${port}/watched/api/board`
  const watchedToken = await signed(watchedUrl)
  const env = { ...clean, HOME: home, XDG_CONFIG_HOME: home, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(home, 'logs'), WRANGLER_REGISTRY_PATH: join(home, 'registry'), CI: '1' }

  let child: ChildProcess | null = null
  let log = ''

  async function start() {
    log = ''
    const started = spawn(
      join(BIN, 'wrangler'),
      [
        'dev',
        '--config',
        join(FIXTURE, 'harness.jsonc'),
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        '0',
        '--persist-to',
        state,
        '--show-interactive-dev-session=false',
        '--var',
        `BOARD_URL:${url}`,
        '--var',
        `BOARD_ISSUER:${ISSUER}`,
        '--var',
        `BOARD_JWKS:${jwks}`,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    child = started
    started.stdout.on('data', (chunk) => (log += chunk))
    started.stderr.on('data', (chunk) => (log += chunk))
    await vi.waitFor(
      async () => {
        if (started.exitCode !== null) throw new Error(`wrangler dev exited ${started.exitCode}:\n${log}`)
        expect((await fetch(url)).status).toBe(200)
      },
      { timeout: 60_000, interval: 250 },
    )
  }

  async function stop() {
    const stopping = child
    child = null
    if (!stopping || stopping.exitCode !== null) return
    const exited = new Promise((resolve) => stopping.once('exit', resolve))
    stopping.kill('SIGTERM')
    await exited
  }

  const bearer =
    (credential: string): typeof fetch =>
    (input, init) => {
      const request = new Request(input, init)
      request.headers.set('authorization', `Bearer ${credential}`)
      return fetch(request)
    }
  const authorized = bearer(token)

  await mkdir(state, { recursive: true })
  await start()
  return {
    url,
    team: board({ backend: http(url, { fetch: authorized }) }).as(null),
    call: async (method: string, path: string, body: unknown) =>
      (await authorized(`${url}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(),
    vb: (args: string[]) => run(process.execPath, [CLI, ...args], { ...clean, HOME: home, XDG_CONFIG_HOME: home, BOARD_URL: url, BOARD_TOKEN: token }),
    instance: async () => (await (await fetch(`http://127.0.0.1:${port}/__test/instance`)).json()) as { instance: string; alarms: number },
    evict: async () => void (await fetch(`http://127.0.0.1:${port}/__test/evict`)),
    drivers: async () => (await fetch(`http://127.0.0.1:${port}/__test/drivers`)).json(),
    watched: {
      team: board({ backend: http(watchedUrl, { fetch: bearer(watchedToken) }) }).as(null),
      attempts: async () => ((await (await fetch(`http://127.0.0.1:${port}/watched/__test/attempts`)).json()) as { attempts: number }).attempts,
      evict: async () => void (await fetch(`http://127.0.0.1:${port}/watched/__test/evict`)),
    },
    async restart() {
      await stop()
      await start()
    },
    log: () => log,
    async close() {
      await stop()
      await rm(home, { recursive: true, force: true })
    },
  }
}

async function served() {
  const home = await tmp('cloudflare-serve-')
  const project = join(home, 'project')
  await mkdir(join(project, '.git'), { recursive: true })
  const port = await freePort()
  const url = `http://127.0.0.1:${port}/api/board`
  const env = { ...clean, HOME: home, XDG_CONFIG_HOME: home }
  const child = spawn(process.execPath, [CLI, 'serve', '--port', String(port), '--no-inspect', '--no-open'], { env, cwd: project, stdio: 'ignore' })
  await vi.waitFor(async () => expect((await fetch(url)).status).toBe(200), { timeout: 30_000, interval: 250 })
  return {
    vb: (args: string[]) => run(process.execPath, [CLI, ...args], { ...env, BOARD_URL: url }, project),
    async close() {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGTERM')
      await exited
      await rm(home, { recursive: true, force: true })
    },
  }
}

const bytes = (length: number) => new Uint8Array(randomBytes(length))

const statuses = (report: ConformanceReport) => report.checks.map((check) => `${check.status}  ${check.group}  ${check.name}`)

describe('cloudflare(), in a Durable Object in workerd', () => {
  let worker: Awaited<ReturnType<typeof workerd>>

  beforeAll(async () => {
    worker = await workerd()
  })
  afterAll(() => worker?.close())

  it('passes every conformance check that vb serve passes, and fails none', async () => {
    const local = await served()
    try {
      const [inWorkerd, inNode] = await Promise.all([worker.vb(['conformance', '--json']), local.vb(['conformance', '--json'])])
      const report = JSON.parse(inWorkerd.stdout) as ConformanceReport
      const baseline = JSON.parse(inNode.stdout) as ConformanceReport
      expect(report.checks.filter((check) => check.status === 'failed')).toEqual([])
      expect(report.checks.filter((check) => check.status === 'passed').length).toBeGreaterThan(50)
      expect(statuses(report)).toEqual(statuses(baseline))
      expect(inWorkerd.code).toBe(0)
    } finally {
      await local.close()
    }
  })

  it('keeps the board when the object is evicted, and when workerd restarts', async () => {
    const posted = await worker.team.post('durable', 'written before the object went away')
    const reply = await worker.team.reply(posted.id, 'and a reply')
    const before = await worker.instance()

    await worker.evict()
    const evicted = await worker.instance()
    expect(evicted.instance).not.toBe(before.instance)
    expect((await worker.team.channel('durable').messages()).messages.map((message) => message.text)).toEqual(['written before the object went away', 'and a reply'])

    await worker.restart()
    expect((await worker.instance()).instance).not.toBe(evicted.instance)
    const thread = await worker.team.thread(posted.id)
    expect([thread.message.id, ...thread.replies.map((message) => message.id)]).toEqual([posted.id, reply.id])
    const after = await worker.team.post('durable', 'written after')
    expect(Number(after.id)).toBeGreaterThan(Number(reply.id))
  })

  it.each(['evict', 'restart'] as const)("sends a scheduled message from the object's alarm, after a %s with it pending", async (how) => {
    const channel = `later-${how}`
    const at = new Date(Date.now() + 3_000)
    await worker.team.schedule(channel, { text: 'sent by the alarm', at })
    const scheduledIn = await worker.instance()
    await worker[how]()
    expect((await worker.instance()).instance).not.toBe(scheduledIn.instance)

    await vi.waitFor(async () => expect((await worker.team.channel(channel).messages()).messages.map((message) => message.text)).toEqual(['sent by the alarm']), {
      timeout: 20_000,
      interval: 500,
    })
    expect((await worker.instance()).alarms).toBeGreaterThan(0)
    const [sent] = (await worker.team.channel(channel).messages()).messages
    expect(new Date(sent!.createdAt).getTime()).toBeGreaterThanOrEqual(at.getTime() - 1_000)
    expect((await worker.team.schedules({ all: true, channel })).map((schedule) => schedule.next)).toEqual([null])
  })

  it('keeps a message, and finds text, past what SQLite binds and matches in a Durable Object', async () => {
    const labels = Object.fromEntries(Array.from({ length: 70 }, (_, n) => [`key-${n}`, `value-${n}`]))
    const mentions = Array.from({ length: 70 }, (_, n) => `@[slack:user:U${n}]`).join(' ')
    const long = 'the quick brown fox jumps over the lazy dog, and then 100% of the way_back again'
    const posted = await worker.team.post('limits', { text: `${long.toUpperCase()} ${mentions}`, labels })
    const replies = await Promise.all(Array.from({ length: 120 }, (_, n) => worker.team.reply(posted.id, `reply ${n}`)))

    const [message] = (await worker.team.channel('limits').messages({ limit: 1 })).messages
    expect(message!.id).toBe(replies.map((reply) => Number(reply.id)).sort((a, b) => b - a)[0]!.toString())
    expect((await worker.team.threads({ label: { 'key-69': 'value-69' } })).threads.map((thread) => thread.message.id)).toEqual([posted.id])
    expect((await worker.team.threads({ mentions: 'slack:user:U69' })).threads.map((thread) => thread.message.id)).toEqual([posted.id])
    expect((await worker.team.threads({ text: long })).threads.map((thread) => thread.message.id)).toEqual([posted.id])
    const thread = await worker.team.thread(posted.id, { limit: 500 })
    expect(thread.message.labels).toEqual(labels)
    expect(thread.replies).toHaveLength(120)
  })

  it("runs a watcher that failed again from the object's alarm, in an object evicted since", async () => {
    const { team, attempts, evict } = worker.watched
    const posted = await team.post('watched', 'needs an answer')
    await vi.waitFor(async () => expect(await attempts()).toBe(1), { timeout: 10_000, interval: 100 })
    await evict()
    await vi.waitFor(async () => expect((await team.thread(posted.id)).replies.map((reply) => reply.text)).toEqual(['answered on attempt 2']), { timeout: 30_000, interval: 500 })
    expect(await attempts()).toBe(2)
  })

  it('keeps attachments in R2, through a restart of the object', async () => {
    const data = bytes(64 * 1024)
    const attachment = await worker.team.upload({ name: 'noise.bin', type: 'application/octet-stream', data })
    const posted = await worker.team.post('files', { text: 'with a file', attachments: [attachment.id] })
    await worker.evict()

    const [message] = (await worker.team.channel('files').messages()).messages
    expect(message!.id).toBe(posted.id)
    expect(message!.attachments).toEqual([{ id: attachment.id, name: 'noise.bin', type: 'application/octet-stream', size: data.byteLength }])
    const downloaded = await worker.team.download(attachment.id)
    expect(downloaded.headers.get('content-type')).toBe('application/octet-stream')
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(data)).toBe(true)
  })

  it('takes a file too big for one request straight into R2, on a URL it signed for that file alone', async () => {
    const data = bytes(5 * 1024 * 1024 + 123)
    const attachment = await worker.team.upload({ name: 'big.bin', type: 'application/octet-stream', data })
    expect(attachment).toMatchObject({ name: 'big.bin', type: 'application/octet-stream', size: data.byteLength })
    await worker.team.post('files', { text: 'with a big file', attachments: [attachment.id] })
    await worker.evict()
    expect(Buffer.from(await (await worker.team.download(attachment.id)).arrayBuffer()).equals(data)).toBe(true)

    const uploads = `${worker.url}/attachments/uploads/`
    const size = 1024
    const started = (await worker.call('POST', '/attachments/uploads', { name: 'by-hand.bin', type: 'application/octet-stream', size })) as { id: string; url: string }
    expect(started.url.startsWith(uploads)).toBe(true)
    const put = async (url: string, body: Uint8Array<ArrayBuffer>, type = 'application/octet-stream') => {
      const response = await fetch(url, { method: 'PUT', headers: { 'content-type': type }, body })
      return [response.status, ((await response.json()) as { error?: { code: string } }).error?.code]
    }
    const [ticket, signature] = started.url.slice(uploads.length).split('.')
    const elsewhere = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(ticket!, 'base64url').toString()), key: `board/attachments/${attachment.id}.json` })).toString('base64url')
    expect(await put(`${uploads}${elsewhere}.${signature}`, bytes(size))).toEqual([403, 'upload_refused'])
    expect(await put(`${uploads}${ticket}.${randomBytes(32).toString('base64url')}`, bytes(size))).toEqual([403, 'upload_refused'])
    expect(await put(started.url, bytes(size + 1))).toEqual([413, 'too_large'])
    expect(await put(started.url, bytes(size), 'text/plain')).toEqual([400, 'invalid_request'])
    expect(await worker.call('POST', `/attachments/uploads/${started.id}`, {})).toMatchObject({ error: { code: 'not_uploaded' } })

    const first = bytes(size)
    expect(await put(started.url, first)).toEqual([201, undefined])
    expect(await put(started.url, bytes(size))).toEqual([409, 'already_uploaded'])
    expect(await worker.call('POST', `/attachments/uploads/${started.id}`, {})).toMatchObject({ attachment: { id: started.id, name: 'by-hand.bin', size } })
    expect(Buffer.from(await (await worker.team.download(started.id)).arrayBuffer()).equals(first)).toBe(true)
    expect(Buffer.from(await (await worker.team.download(attachment.id)).arrayBuffer()).equals(data)).toBe(true)
  })

  it("counts the rows a statement changed, and undoes a transaction that throws, on the object's SQLite", async () => {
    expect(await worker.drivers()).toEqual({
      changes: [1, 1, 2, 0],
      rolledBack: true,
      committed: true,
      again: false,
      undone: true,
      counted: [{ rows: 3 }],
      rows: [
        { id: 1, value: 'b', flag: null },
        { id: 2, value: 'b', flag: null },
        { id: 4, value: 'written', flag: 1 },
      ],
      one: { value: 'b' },
      none: null,
    })
  })

  it('wires up with the types Cloudflare publishes for a Durable Object and an R2 bucket, and bundles as wrangler deploys it', async () => {
    const checked = await run(join(BIN, 'tsc'), ['--noEmit', '-p', FIXTURE], clean)
    expect(checked.stdout + checked.stderr).toBe('')
    expect(checked.code).toBe(0)
    const out = await tmp('cloudflare-bundle-')
    const bundled = await run(join(BIN, 'wrangler'), ['deploy', '--dry-run', '--outdir', out, '--config', join(FIXTURE, 'wrangler.jsonc')], { ...clean, HOME: out, XDG_CONFIG_HOME: out, WRANGLER_SEND_METRICS: 'false', CI: '1' })
    expect(bundled.code).toBe(0)
  })
})
