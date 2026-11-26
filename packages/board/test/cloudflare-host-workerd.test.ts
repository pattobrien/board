import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { tmp } from './cli-harness.ts'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 90_000 })

const FIXTURE = join(import.meta.dirname, 'fixtures', 'cloudflare-host')
const WRANGLER = join(import.meta.dirname, '..', 'node_modules', '.bin', 'wrangler')
const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')

const TEAM = 'fixture'
const AUD = 'fixture-access-application-aud-tag'
const OWNER = 'ada@example.com'
const OWNER_TOKEN = 'fixture-owner-token-0123456789-0123456789'
const CI_TOKEN = 'fixture-ci-token-0123456789-0123456789-01'

const keys = await generateKeyPair('RS256')
const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'access', alg: 'RS256' }] })

const accessAssertion = (email: string, audience = AUD) =>
  new SignJWT({ email, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: 'access' })
    .setIssuer(`https://${TEAM}.cloudflareaccess.com`)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(keys.privateKey)

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })

const withoutAmbientCredentials = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX|GROK|PI_|AI_AGENT|BOARD|VERCEL|ACTIONS_ID_TOKEN|WRANGLER|CLOUDFLARE)/.test(key)))

const WITHOUT_BROWSER_BUILDS = { WRANGLER_BUILD_CONDITIONS: 'workerd,worker', WRANGLER_BUILD_PLATFORM: 'node' }

type Worker = { origin: string; url: string; output(): string; stop(): Promise<void> }

async function wranglerDev(script: string, bundlerEnv: NodeJS.ProcessEnv = {}): Promise<Worker> {
  const [port, inspectorPort] = [await freePort(), await freePort()]
  const origin = `http://127.0.0.1:${port}`
  const url = `${origin}/api/board`
  const vars = { BOARD_URL: url, ACCESS_TEAM: TEAM, ACCESS_AUD: AUD, ACCESS_JWKS: jwks, OWNER_EMAIL: OWNER, OWNER_TOKEN, CI_TOKEN }
  const child: ChildProcess = spawn(
    WRANGLER,
    [
      'dev',
      script,
      '--config',
      'wrangler.jsonc',
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--inspector-port',
      String(inspectorPort),
      '--persist-to',
      await tmp('wrangler-state-'),
      '--show-interactive-dev-session=false',
      ...Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`]),
    ],
    { cwd: FIXTURE, env: { ...withoutAmbientCredentials(), ...bundlerEnv, HOME: await tmp('wrangler-home-'), XDG_CONFIG_HOME: await tmp('wrangler-config-'), WRANGLER_SEND_METRICS: 'false', CI: '1' } },
  )
  let output = ''
  child.stdout?.on('data', (chunk) => (output += chunk))
  child.stderr?.on('data', (chunk) => (output += chunk))
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const stop = async () => {
    child.kill('SIGTERM')
    await exited
  }
  try {
    await vi.waitFor(
      async () => {
        if (child.exitCode !== null) throw new Error(`wrangler dev exited with ${child.exitCode}`)
        expect((await fetch(`${url}/me`)).status).toBe(401)
      },
      { timeout: 60_000, interval: 250 },
    )
  } catch (error) {
    await stop()
    throw new Error(`${(error as Error).message}\n${output}`)
  }
  return { origin, url, output: () => output, stop }
}

describe('a board and its inspector in workerd', () => {
  let worker: Worker
  let home: string
  let cwd: string

  beforeAll(async () => {
    worker = await wranglerDev('worker.ts', WITHOUT_BROWSER_BUILDS)
    home = await tmp('workerd-home-')
    cwd = await tmp('workerd-cwd-')
  })
  afterAll(() => worker?.stop())

  const vb = (args: string[], token: string = OWNER_TOKEN) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...withoutAmbientCredentials(), HOME: home, XDG_CONFIG_HOME: join(home, '.config'), BOARD_URL: worker.url, BOARD_TOKEN: token } })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => (stdout += chunk))
      child.stderr.on('data', (chunk) => (stderr += chunk))
      child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
      child.stdin.end()
    })

  const inspectorPageHeaders = async (email: string) => ({ 'cf-access-jwt-assertion': await accessAssertion(email), 'x-inspect-token': 'page', 'sec-fetch-site': 'same-origin', origin: worker.origin })

  const proxied = async (email: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${worker.origin}/board${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(await inspectorPageHeaders(email)), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  it('takes the CLI for the person its token names, and for their agent with --as', async () => {
    expect(await vb(['whoami'])).toEqual({
      code: 0,
      stderr: '',
      stdout: `ada (cloudflare:user:${OWNER})\nboard   ${worker.url}\nsource  BOARD_TOKEN\n`,
    })
    expect((await vb(['whoami', '--as', 'claude'])).stdout).toContain(`claude via ada (cloudflare:user:${OWNER}+claude)\n`)
  })

  it('posts, replies, reads, and waits from the CLI, with the page answering as the same person', async () => {
    const posted = await vb(['post', 'dev', 'is the deploy green?', '--as', 'claude'])
    expect(posted).toMatchObject({ code: 0, stderr: '' })
    const id = posted.stdout.trim()
    expect(id).toMatch(/^\d+$/)

    const waiting = vb(['wait', id, '--as', 'claude', '--timeout', '20'])
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const answered = await proxied(OWNER, '/messages', { re: id, text: 'green, from the page' })
    expect(answered.status).toBe(201)
    const fromPage = ((await answered.json()) as { message: { id: string; by: unknown } }).message
    expect(fromPage.by).toEqual({ actor: `cloudflare:user:${OWNER}`, principal: `cloudflare:user:${OWNER}`, profile: null })
    const waited = await waiting
    expect(waited).toMatchObject({ code: 0, stderr: '' })
    expect(waited.stdout).toContain('ada: green, from the page')
    expect(await vb(['reply', id, 'thanks'])).toMatchObject({ code: 0, stderr: '' })

    const read = await vb(['read', id])
    expect(read.code).toBe(0)
    expect(read.stdout).toContain('claude via ada')
    expect(read.stdout).toContain('is the deploy green?')
    expect(read.stdout).toContain('thanks')
    expect(read.stdout).toContain('green, from the page')

    expect((await proxied(OWNER, `/messages/${id}/edit`, { text: 'is the deploy green? (edited in the page)' })).status).toBe(200)
    expect(await vb(['edit', fromPage.id, 'green (edited in the terminal)'])).toMatchObject({ code: 0, stderr: '' })
    const after = (await vb(['read', id])).stdout
    expect(after).toContain('is the deploy green? (edited in the page)')
    expect(after).toContain('green (edited in the terminal)')
  })

  it('tells the CLI its token is wrong, with nothing about Vercel in the way', async () => {
    const refused = await vb(['whoami'], 'not-the-token-0123456789-0123456789-0123456789')
    expect(refused.code).toBe(1)
    expect(refused.stdout).toBe('')
    expect(refused.stderr).toContain('BOARD_TOKEN')
    expect(refused.stderr).not.toMatch(/vercel login|Deployment Protection/i)
    expect(refused.stderr).not.toContain('not-the-token')
  })

  it('lets a project token in only once a grant names it, and names a person in a grant by email', async () => {
    const before = await vb(['whoami'], CI_TOKEN)
    expect(before.code).toBe(1)
    expect(before.stderr).toContain('no grant lets in project prj_ci in production')
    expect(await vb(['grants', 'create', '--project', 'prj_ci', '--environment', 'production', '--can', 'ci/=post'])).toMatchObject({ code: 0, stderr: '' })
    const after = await vb(['whoami'], CI_TOKEN)
    expect(after.stdout).toContain('ci (vercel:project:prj_ci:production)\n')
    expect(after.stdout).toMatch(/can\s+ci\/\s+post/)
    expect(await vb(['post', 'ci/builds', 'green'], CI_TOKEN)).toMatchObject({ code: 0 })
    expect((await vb(['post', 'dev', 'not mine'], CI_TOKEN)).code).toBe(1)

    expect(await vb(['grants', 'create', '--user', 'Grace@Example.com', '--can', 'ops/=read'])).toMatchObject({ code: 0, stderr: '' })
    const grace = await proxied('grace@example.com', '/messages', { channel: 'ops', text: 'not allowed' })
    expect(grace.status).toBe(403)
    expect((await proxied('grace@example.com', '/messages', { channel: 'dev', text: 'allowed' })).status).toBe(201)
  })

  it('serves the inspector to a visitor Access let through, as that visitor, and to no one else', async () => {
    const jwt = { 'cf-access-jwt-assertion': await accessAssertion(OWNER) }
    const page = await fetch(`${worker.origin}/c/dev`, { headers: jwt })
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('<meta name="inspect-profile" content="null">')
    expect(html).not.toContain('inspect-named')
    const bundle = await fetch(`${worker.origin}/app.js`, { headers: jwt })
    expect(bundle.headers.get('content-type')).toContain('javascript')
    expect(await bundle.text()).toBe(await readFile(join(import.meta.dirname, '..', 'dist', 'inspect', 'app.js'), 'utf8'))

    expect(await (await proxied(OWNER, '/me')).json()).toMatchObject({ actor: `cloudflare:user:${OWNER}`, kind: 'person', handle: 'ada' })
    expect(await (await proxied(OWNER, '/me', undefined, { 'x-board-profile': 'reviewer' })).json()).toMatchObject({ actor: `cloudflare:user:${OWNER}+reviewer`, via: { name: 'ada' } })

    for (const path of ['/', '/app.js', '/board/me']) expect((await fetch(`${worker.origin}${path}`, { headers: { 'x-inspect-token': 'page' } })).status).toBe(401)
    const elsewhere = { 'cf-access-jwt-assertion': await accessAssertion(OWNER, 'another-application'), 'x-inspect-token': 'page' }
    expect((await fetch(`${worker.origin}/board/me`, { headers: elsewhere })).status).toBe(401)
    expect((await proxied(OWNER, '/messages', { channel: 'dev', text: 'forged' }, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await proxied(OWNER, '/messages', { channel: 'dev', text: 'forged' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await vb(['read', 'dev'])).stdout).not.toContain('forged')
  })
})

describe('the published entry points in workerd', () => {
  let worker: Worker

  beforeAll(async () => {
    worker = await wranglerDev('published.ts')
  })
  afterAll(() => worker?.stop())

  it('name a caller by token and by Access, and serve the page from the package, as wrangler bundles them', async () => {
    const me = async (headers: Record<string, string>) => {
      const response = await fetch(`${worker.url}/me`, { headers })
      return { status: response.status, ...((await response.json()) as { actor?: string; error?: { message: string } }) }
    }
    expect(await me({ authorization: `Bearer ${OWNER_TOKEN}` })).toMatchObject({ status: 200, actor: `cloudflare:user:${OWNER}` })
    expect(await me({ authorization: `Bearer ${OWNER_TOKEN}`, 'x-board-profile': 'claude' })).toMatchObject({ status: 200, actor: `cloudflare:user:${OWNER}+claude` })
    expect(await me({ authorization: 'Bearer not-the-token' })).toMatchObject({ status: 401, error: { message: 'invalid token' } })
    expect(await me({ 'cf-access-jwt-assertion': await accessAssertion(OWNER) })).toMatchObject({ status: 200, actor: `cloudflare:user:${OWNER}` })
    expect(await me({ 'cf-access-jwt-assertion': await accessAssertion(OWNER, 'another-application') })).toMatchObject({ status: 401 })

    const jwt = { 'cf-access-jwt-assertion': await accessAssertion(OWNER) }
    expect(await (await fetch(`${worker.origin}/app.js`, { headers: jwt })).text()).toBe(await readFile(join(import.meta.dirname, '..', 'dist', 'inspect', 'app.js'), 'utf8'))
    expect((await fetch(worker.origin, { headers: jwt })).status).toBe(200)
    expect((await fetch(worker.origin)).status).toBe(401)
    const visiting = await fetch(`${worker.origin}/board/me`, { headers: { ...jwt, 'x-inspect-token': 'page', 'sec-fetch-site': 'same-origin' } })
    expect(await visiting.json()).toMatchObject({ actor: `cloudflare:user:${OWNER}`, kind: 'person' })
  })
})
