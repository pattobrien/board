import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { build } from 'tsdown'
import { afterAll, describe, expect, it } from 'vitest'
import { local } from '../src/backend-local/index.ts'
import { createBoardClient, type BoardClient, type ProfileOption } from '../src/client/client.ts'
import { bearerTokens, callers, cloudflareAccess, inspector, person, project } from '../src/cloudflare/index.ts'
import { board } from '../src/server/index.default.ts'

const ORIGIN = 'https://board.example.com'
const URL_ = `${ORIGIN}/api/board`
const TEAM = 'acme'
const ISSUER = `https://${TEAM}.cloudflareaccess.com`
const AUD = 'aud-tag-of-the-access-application-0123456789abcdef'
const ADA_TOKEN = 'ada-cli-token-0123456789-0123456789-0123456789'
const CI_TOKEN = 'ci-token-0123456789-0123456789-0123456789-0123'

const keys = await generateKeyPair('RS256')
const other = await generateKeyPair('RS256')
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'access', alg: 'RS256' }] })

type Assertion = { email?: string; issuer?: string; audience?: string; expires?: string | number; key?: CryptoKey; claims?: Record<string, unknown> }

const accessAssertion = ({ email = 'ada@example.com', issuer = ISSUER, audience = AUD, expires = '1h', key = keys.privateKey, claims = {} }: Assertion = {}) =>
  new SignJWT({ email, type: 'app', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'access' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject('7335d417-61da-459d-899c-0a01c76a2f94')
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(key)

const access = cloudflareAccess({ team: TEAM, audience: AUD, jwks })
const backend = local({ memory: true })
const team = board({
  backend,
  url: URL_,
  basePath: '/api/board',
  authenticate: callers(
    access,
    bearerTokens([
      { token: ADA_TOKEN, principal: person('Ada@Example.com') },
      { token: CI_TOKEN, principal: project('prj_ci') },
    ]),
  ),
})
afterAll(() => backend.close())

const ask = (path: string, headers: Record<string, string> = {}, body?: unknown) =>
  team.fetch(
    new Request(`${URL_}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )

const cli = (token: string, profile: ProfileOption = null) =>
  createBoardClient({ url: URL_, token, profile, fetch: (input, init) => team.fetch(new Request(input, init)) })

const messageOf = async (reader: BoardClient, id: string) => {
  const { message, replies } = await reader.thread(id)
  return [message, ...replies].find((found) => found.id === id)
}
const textOf = async (reader: BoardClient, id: string) => (await messageOf(reader, id))?.text

const browser = async (claims: Assertion = {}, profile: ProfileOption = null) => {
  const jwt = await accessAssertion(claims)
  return createBoardClient({ url: URL_, headers: { 'cf-access-jwt-assertion': jwt }, profile, fetch: (input, init) => team.fetch(new Request(input, init)) })
}

describe('bearerTokens()', () => {
  it('names the principal a token is for, a person with everything a person gets', async () => {
    expect(await cli(ADA_TOKEN).me()).toMatchObject({
      actor: 'cloudflare:user:ada@example.com',
      principal: 'cloudflare:user:ada@example.com',
      kind: 'person',
      handle: 'ada',
      name: 'ada',
      profile: null,
    })
    expect((await cli(ADA_TOKEN).me()).can).toEqual({ '*': ['read', 'post', 'react', 'label', 'sync', 'manage'] })
    expect((await cli(ADA_TOKEN).grants()).map((grant) => grant.id)).toEqual(['g1', 'g2', 'g3'])
  })

  it('refuses any other token with a 401 that says nothing of it', async () => {
    for (const token of ['nope', `${ADA_TOKEN}x`, ADA_TOKEN.slice(0, -1), ADA_TOKEN.toUpperCase()]) {
      const refused = await ask('/me', { authorization: `Bearer ${token}` })
      expect(refused.status).toBe(401)
      const body = await refused.text()
      expect(JSON.parse(body)).toMatchObject({ error: { code: 'unauthorized', message: 'invalid token' } })
      expect(body).not.toContain(token)
    }
    expect((await ask('/me')).status).toBe(401)
  })

  it('takes no other token for one of its own, however many are tried', async () => {
    const verify = bearerTokens([{ token: ADA_TOKEN, principal: person('ada@example.com') }])
    const asked = (credential: string) => verify({ credential, claims: { profile: null, avatar: null, scope: null }, audience: URL_, headers: new Headers(), board: { project: async () => ({ id: null, teamId: null }), issuers: [] } })
    expect(await asked(ADA_TOKEN)).toMatchObject({ id: 'cloudflare:user:ada@example.com' })
    const tried = await Promise.all(Array.from({ length: 4000 }, (_, index) => asked(`${ADA_TOKEN}-${index}`)))
    expect(tried.filter((found) => found !== null)).toEqual([])
  })

  it("won't be made with a token too short to be a secret, or one two principals share", () => {
    expect(() => bearerTokens([{ token: 'short', principal: person('ada@example.com') }])).toThrow('at least 32 characters')
    expect(() => bearerTokens([{ token: undefined as unknown as string, principal: person('ada@example.com') }])).toThrow('at least 32 characters')
    expect(() =>
      bearerTokens([
        { token: ADA_TOKEN, principal: person('ada@example.com') },
        { token: ADA_TOKEN, principal: project('prj_ci') },
      ]),
    ).toThrow('share a token')
    expect(() => bearerTokens([{ token: 'short', principal: person('ada@example.com') }])).not.toThrow('short')
  })

  it('lets in a project only as far as a grant that names it says', async () => {
    const refused = await ask('/me', { authorization: `Bearer ${CI_TOKEN}` })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ error: { hint: 'Grant it: vb grants create --project prj_ci --environment production' } })
    const { grant } = await cli(ADA_TOKEN).createGrant({ principals: [{ kind: 'project', project: 'prj_ci', environments: ['production'] }], can: { 'ci/': ['post'] } })
    expect(await cli(CI_TOKEN).me()).toMatchObject({ actor: 'vercel:project:prj_ci:production', kind: 'deployment', handle: 'ci', can: { 'ci/': ['post'] } })
    expect((await cli(CI_TOKEN).post('ci/builds', 'green')).by).toMatchObject({ actor: 'vercel:project:prj_ci:production' })
    await expect(cli(CI_TOKEN).post('dev', 'not mine to post in')).rejects.toMatchObject({ status: 403 })
    await cli(ADA_TOKEN).revokeGrant(grant.id)
    await expect(cli(CI_TOKEN).me()).rejects.toMatchObject({ status: 403 })
  })
})

describe('person() and project()', () => {
  it('name a person by their email, lowercased, and a project as a grant does', () => {
    expect(person(' Ada.Lovelace@Example.com ')).toEqual({ id: 'cloudflare:user:ada.lovelace@example.com', kind: 'person', handle: 'ada.lovelace' })
    expect(project('prj_ci')).toEqual({ id: 'vercel:project:prj_ci:production', kind: 'deployment', handle: 'ci' })
    expect(project('prj_ci', 'preview')).toMatchObject({ id: 'vercel:project:prj_ci:preview' })
    for (const email of ['ada', 'ada+work@example.com', 'ada @example.com', '']) expect(() => person(email)).toThrow(TypeError)
    for (const id of ['ci', 'prj_', 'prj_ci-bot', 'prj_ci:production']) expect(() => project(id)).toThrow(TypeError)
  })
})

describe('cloudflareAccess()', () => {
  it('names the person an assertion is for, by the email Access verified', async () => {
    expect(await (await browser()).me()).toMatchObject({ actor: 'cloudflare:user:ada@example.com', kind: 'person', handle: 'ada' })
    expect(await (await browser({ email: 'Grace@Example.com' })).me()).toMatchObject({ actor: 'cloudflare:user:grace@example.com', handle: 'grace' })
  })

  it('refuses an assertion for another application, from another team, signed with another key, or expired', async () => {
    const refusals: [Assertion, RegExp][] = [
      [{ audience: 'another-application' }, /"aud"/],
      [{ issuer: 'https://evil.cloudflareaccess.com' }, /"iss"/],
      [{ key: other.privateKey }, /signature verification failed/],
      [{ expires: Math.floor(Date.now() / 1000) - 60 }, /"exp"/],
    ]
    for (const [claims, why] of refusals) {
      const jwt = await accessAssertion(claims)
      const refused = await ask('/me', { 'cf-access-jwt-assertion': jwt })
      expect(refused.status).toBe(401)
      const body = await refused.text()
      expect(JSON.parse(body).error.message).toMatch(why)
      expect(body).not.toContain(jwt)
    }
    expect((await ask('/me', { 'cf-access-jwt-assertion': 'not-a-jwt' })).status).toBe(401)
    const unsigned = `${btoa(JSON.stringify({ alg: 'none' }))}.${btoa(JSON.stringify({ iss: ISSUER, aud: AUD, email: 'ada@example.com', exp: Math.floor(Date.now() / 1000) + 600 }))}.`
    expect((await ask('/me', { 'cf-access-jwt-assertion': unsigned })).status).toBe(401)
  })

  it('refuses an assertion that names no person: a service token, or an email an ID cannot hold', async () => {
    for (const claims of [{ email: '' }, { email: 'ada+work@example.com' }]) expect((await ask('/me', { 'cf-access-jwt-assertion': await accessAssertion(claims) })).status).toBe(403)
  })

  it("answers no other site's page, which a browser would send a visitor's assertion along for", async () => {
    const jwt = { 'cf-access-jwt-assertion': await accessAssertion() }
    expect((await ask('/me', { ...jwt, 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await ask('/me', { ...jwt, origin: 'https://evil.example' })).status).toBe(403)
    expect((await ask('/messages', { ...jwt, 'sec-fetch-site': 'same-site', origin: 'https://evil.example.com' }, { channel: 'dev', text: 'forged' })).status).toBe(403)
    expect((await ask('/me', { ...jwt, 'sec-fetch-site': 'same-origin', origin: ORIGIN })).status).toBe(200)
  })

  it('reads the keys of the team it was given, at its certs URL', async () => {
    const asked: string[] = []
    const real = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      asked.push(String(input instanceof Request ? input.url : input))
      return Response.json({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'access', alg: 'RS256' }] })
    }) as typeof fetch
    try {
      const remote = cloudflareAccess({ team: TEAM, audience: AUD })
      const headers = new Headers({ 'cf-access-jwt-assertion': await accessAssertion() })
      expect(await remote.visitor(headers)).toMatchObject({ login: 'ada@example.com' })
      expect(await remote.visitor(headers)).toMatchObject({ login: 'ada@example.com' })
      expect(asked).toEqual([`${ISSUER}/cdn-cgi/access/certs`])
    } finally {
      globalThis.fetch = real
    }
    expect(() => cloudflareAccess({ team: 'https://acme.cloudflareaccess.com', audience: AUD })).toThrow(TypeError)
    expect(() => cloudflareAccess({ team: TEAM, audience: '' })).toThrow(TypeError)
  })
})

describe('one person, by token or by Cloudflare Access', () => {
  it('is one principal: what they wrote one way is theirs to change the other', async () => {
    const terminal = cli(ADA_TOKEN)
    const page = await browser()
    expect((await page.me()).principal).toBe((await terminal.me()).principal)
    const fromTerminal = await terminal.post('dev', 'from the terminal')
    const fromPage = await page.post('dev', 'from the page')
    expect(fromPage.by).toEqual(fromTerminal.by)
    await page.edit(fromTerminal.id, 'edited in the page')
    expect(await textOf(terminal, fromTerminal.id)).toBe('edited in the page')
    await terminal.edit(fromPage.id, 'edited in the terminal')
    expect(await textOf(page, fromPage.id)).toBe('edited in the terminal')
    await terminal.delete(fromPage.id)
    const grace = await browser({ email: 'grace@example.com' })
    await expect(grace.edit(fromTerminal.id, "not grace's")).rejects.toMatchObject({ status: 403 })
  })

  it('writes as a profile of theirs, shown through them, which they change as themselves', async () => {
    const claude = cli(ADA_TOKEN, 'claude')
    expect(await claude.me()).toMatchObject({
      actor: 'cloudflare:user:ada@example.com+claude',
      principal: 'cloudflare:user:ada@example.com',
      profile: 'claude',
      handle: 'ada/claude',
      name: 'claude',
      via: { name: 'ada' },
    })
    const written = await claude.post('dev', 'on it')
    expect(written.by).toEqual({ actor: 'cloudflare:user:ada@example.com+claude', principal: 'cloudflare:user:ada@example.com', profile: 'claude' })
    expect(written.author).toMatchObject({ name: 'claude', via: { name: 'ada' } })
    const pageClaude = await browser({}, 'claude')
    await pageClaude.edit(written.id, 'on it, from the page')
    expect(await messageOf(claude, written.id)).toMatchObject({ text: 'on it, from the page', by: written.by })
    await expect(cli(ADA_TOKEN, 'codex').edit(written.id, "not codex's")).rejects.toMatchObject({ status: 403 })
    await (await browser()).edit(written.id, 'ada herself')
    expect(await messageOf(claude, written.id)).toMatchObject({ text: 'ada herself', by: written.by })
  })

  it('is named in a grant by their email, which holds on both ways in', async () => {
    const terminal = cli(ADA_TOKEN)
    const { grant } = await terminal.createGrant({ principals: [{ kind: 'user', email: 'Grace@Example.com' }], can: { 'ops/': ['read'] } })
    expect(grant.principals).toMatchObject([{ kind: 'user', userId: 'grace@example.com' }])
    const grace = await browser({ email: 'grace@example.com' })
    await expect(grace.post('ops', 'not allowed')).rejects.toMatchObject({ status: 403 })
    expect((await grace.post('dev', 'allowed')).by.actor).toBe('cloudflare:user:grace@example.com')
    expect(await terminal.explain('ops/deploys', { user: 'grace@example.com' })).toMatchObject({ pattern: 'ops/', level: 'principal', can: ['read'] })
    await terminal.revokeGrant(grant.id)
  })
})

describe('inspector()', () => {
  const PAGE_SCRIPT = 'console.log("the page")'
  const sent: Request[] = []
  const inspect = inspector({
    page: PAGE_SCRIPT,
    url: URL_,
    access,
    fetch: (request) => {
      sent.push(request.clone())
      return team.fetch(request)
    },
  })
  const BROWSER = { 'x-inspect-token': 'page', 'sec-fetch-site': 'same-origin', origin: ORIGIN }

  const visit = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown; as?: Assertion | null } = {}) =>
    inspect(
      new Request(`${ORIGIN}${path}`, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: {
          ...(init.as === null ? {} : { 'cf-access-jwt-assertion': await accessAssertion(init.as ?? {}) }),
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    )

  const inspectorPage = async (profile: ProfileOption = null, as: Assertion = {}): Promise<BoardClient> => {
    const jwt = await accessAssertion(as)
    return createBoardClient({
      url: `${ORIGIN}/board`,
      headers: { ...BROWSER, 'cf-access-jwt-assertion': jwt },
      profile,
      fetch: (input, init) => inspect(new Request(input, init)),
    })
  }

  it('serves the page and its bundle to a visitor Access let through, starting as themselves', async () => {
    for (const path of ['/', '/c/dev', '/tasks', '/settings/access']) {
      const response = await visit(path)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-security-policy')).toContain("script-src 'self'")
      const html = await response.text()
      expect(html).toContain('<meta name="inspect-base" content="">')
      expect(html).toContain('<meta name="inspect-profile" content="null">')
      expect(html).not.toContain('inspect-named')
      expect(html).toMatch(/<script type="module" src="\/app\.js\?v=[^"]+"><\/script>/)
    }
    const bundle = await visit('/app.js?v=1')
    expect(bundle.headers.get('content-type')).toContain('javascript')
    expect(await bundle.text()).toBe(PAGE_SCRIPT)
  })

  it('serves nothing to a request Access named no one for, or whose assertion fails', async () => {
    for (const path of ['/', '/app.js', '/board/me']) {
      const none = await visit(path, { as: null, headers: BROWSER })
      expect(none.status).toBe(401)
      const forged = await visit(path, { as: { key: other.privateKey }, headers: BROWSER })
      expect(forged.status).toBe(401)
      expect(await forged.text()).not.toContain(PAGE_SCRIPT)
    }
    expect((await visit('/board/me', { as: { email: '' }, headers: BROWSER })).status).toBe(403)
  })

  it('reads and writes as the visitor, the same person their token names, with no profile asked for', async () => {
    const ada = await inspectorPage()
    expect(await ada.me()).toMatchObject({ actor: 'cloudflare:user:ada@example.com', kind: 'person', handle: 'ada' })
    const root = await ada.post('inspected', 'from the inspector')
    expect(root.by).toEqual({ actor: 'cloudflare:user:ada@example.com', principal: 'cloudflare:user:ada@example.com', profile: null })
    await cli(ADA_TOKEN).edit(root.id, 'fixed from the terminal')
    expect(await textOf(ada, root.id)).toBe('fixed from the terminal')
    const fromCli = await cli(ADA_TOKEN, 'claude').reply(root.id, 'claude here')
    await ada.edit(fromCli.id, 'ada fixed claude')
    expect(await textOf(cli(ADA_TOKEN), fromCli.id)).toBe('ada fixed claude')
    const grace = await inspectorPage(null, { email: 'grace@example.com' })
    expect((await grace.reply(root.id, 'grace too')).by.actor).toBe('cloudflare:user:grace@example.com')
    await expect(grace.edit(root.id, "not grace's")).rejects.toMatchObject({ status: 403 })
  })

  it('switches to a profile of the visitor when the page names one', async () => {
    const reviewer = await inspectorPage({ name: 'reviewer', avatar: 'https://example.com/r.png' })
    expect(await reviewer.me()).toMatchObject({ actor: 'cloudflare:user:ada@example.com+reviewer', handle: 'ada/reviewer', via: { name: 'ada' }, avatar: 'https://example.com/r.png' })
    expect((await reviewer.post('inspected', 'looks good')).by).toMatchObject({ actor: 'cloudflare:user:ada@example.com+reviewer', profile: 'reviewer' })
  })

  it('sends the board the visitor’s assertion and nothing else a browser sent', async () => {
    sent.length = 0
    const jwt = await accessAssertion()
    const response = await inspect(
      new Request(`${ORIGIN}/board/me`, { headers: { ...BROWSER, 'cf-access-jwt-assertion': jwt, cookie: 'CF_Authorization=x', authorization: 'Bearer from-the-browser', 'x-board-can': '*=all' } }),
    )
    expect(response.status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe(`${URL_}/me`)
    expect(Object.fromEntries(sent[0]!.headers)).toEqual({ 'cf-access-jwt-assertion': jwt })
  })

  it('answers only its own page: no write from another origin, and no read another site asked for', async () => {
    const write = (headers: Record<string, string>) => visit('/board/messages', { headers, body: { channel: 'inspected', text: 'forged' } })
    expect((await visit('/board/me')).status).toBe(403)
    expect((await visit('/board/me', { headers: { ...BROWSER, 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    expect((await write({ 'x-inspect-token': 'page' })).status).toBe(403)
    expect((await write({ ...BROWSER, origin: 'https://evil.example' })).status).toBe(403)
    expect((await write({ ...BROWSER, 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await visit('/board/%2E%2E%2Fsecret', { headers: BROWSER })).status).toBe(400)
    expect((await visit('/c/dev', { method: 'POST', headers: BROWSER })).status).toBe(405)
    expect((await cli(ADA_TOKEN).channel('inspected').messages()).messages.map((message) => message.text)).not.toContain('forged')
    expect((await write(BROWSER)).status).toBe(201)
  })

  it('streams the board’s events to the page', async () => {
    const controller = new AbortController()
    const events = (await inspectorPage()).events({ channel: 'live' }, { signal: controller.signal })
    const next = events.next()
    await new Promise((resolve) => setTimeout(resolve, 100))
    await cli(ADA_TOKEN).post('live', 'hello')
    expect((await next).value).toMatchObject({ type: 'message.posted', message: { text: 'hello' } })
    controller.abort()
  })

  it('is served under a base path too', async () => {
    const under = inspector({ page: PAGE_SCRIPT, url: URL_, access, fetch: team.fetch, basePath: '/inspect/' })
    const jwt = { 'cf-access-jwt-assertion': await accessAssertion() }
    const html = await (await under(new Request(`${ORIGIN}/inspect/c/dev`, { headers: jwt }))).text()
    expect(html).toContain('<meta name="inspect-base" content="/inspect">')
    expect((await under(new Request(`${ORIGIN}/inspect/app.js`, { headers: jwt }))).status).toBe(200)
    expect(await (await under(new Request(`${ORIGIN}/inspect/board/me`, { headers: { ...jwt, ...BROWSER } }))).json()).toMatchObject({ actor: 'cloudflare:user:ada@example.com' })
    expect((await under(new Request(`${ORIGIN}/`, { headers: jwt }))).status).toBe(404)
  })
})

describe('@vercel/board/cloudflare in a Worker', () => {
  const NODE = /\b(?:from|import)\s*\(?\s*["'](?:node:[\w/]+|(?:fs|path|os|crypto|child_process|http|https|net|dns|util|async_hooks|stream|url|module|worker_threads)(?:\/[\w/]+)?)["']/

  it('bundles with the board it serves and nothing from Node, as a Worker resolves the package', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-worker-'))
    const entry = join(import.meta.dirname, `.worker-entry-${process.pid}-${Math.random().toString(36).slice(2)}.ts`)
    await writeFile(
      entry,
      [
        "import { board, type Backend } from '@vercel/board'",
        "import { bearerTokens, callers, cloudflareAccess, inspector, person } from '@vercel/board/cloudflare'",
        "import page from '@vercel/board/inspect/page'",
        'declare const backend: Backend',
        "const access = cloudflareAccess({ team: 'acme', audience: 'aud' })",
        "const url = 'https://board.example.com/api/board'",
        "export const team = board({ backend, url, authenticate: callers(access, bearerTokens([{ token: 'x'.repeat(32), principal: person('ada@example.com') }])) })",
        'export const inspect = inspector({ page, url, access, fetch: team.fetch })',
      ].join('\n'),
    )
    try {
      await build({
        config: false,
        entry: { worker: entry },
        outDir: dir,
        platform: 'browser',
        format: 'esm',
        dts: false,
        clean: false,
        logLevel: 'silent',
        deps: { alwaysBundle: [/.*/], onlyBundle: false },
        inputOptions: { resolve: { conditionNames: ['workerd', 'worker', 'browser', 'import', 'default'] } },
      })
      const found: string[] = []
      const names = (await readdir(dir, { recursive: true })).filter((name) => /\.m?js$/.test(name))
      expect(names.length).toBeGreaterThan(0)
      let all = ''
      for (const name of names) {
        const text = await readFile(join(dir, name), 'utf8')
        all += text
        const match = text.match(NODE)
        if (match) found.push(`${name}: ${match[0]}`)
      }
      expect(found).toEqual([])
      expect(all).toContain('cf-access-jwt-assertion')
      expect(all).toContain(await readFile(join(import.meta.dirname, '..', 'dist', 'inspect', 'app.js'), 'utf8').then((script) => JSON.stringify(script).slice(0, 200)))
    } finally {
      await rm(entry, { force: true })
      await rm(dir, { recursive: true, force: true })
    }
  })
})
