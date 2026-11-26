import { board, HttpError, type Backend, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { bearerTokens, callers, cloudflareAccess, inspector, person, type CloudflareAccess, type InspectorHandler } from '@vercel/board/cloudflare'
import page from '@vercel/board/inspect/page'
import { createLocalJWKSet } from 'jose'

type BoardNamespace = { getByName(name: string): { fetch(request: Request): Promise<Response> } }

type Env = {
  BOARD: BoardNamespace
  BOARD_URL: string
  ACCESS_TEAM: string
  ACCESS_AUD: string
  ACCESS_JWKS: string
  OWNER_EMAIL: string
  OWNER_TOKEN: string
}

const MOUNT = '/api/board'

const { trust: _grants, ...stored } = local({ memory: true })

const backend: Backend = {
  ...stored,
  async me(caller) {
    if (!('identity' in caller)) throw new HttpError(501, 'not_supported', 'this board answers only its callers')
    const { principal, author, actor } = caller.identity
    return {
      actor: actor.id,
      principal: principal.id,
      kind: actor.kind,
      handle: actor.handle,
      name: actor.name,
      avatar: actor.avatar,
      profile: author.profile,
      ...(actor.via ? { via: actor.via } : {}),
      expiresAt: principal.expiresAt?.toISOString() ?? null,
      can: principal.access.summary(),
    }
  },
}

let access: CloudflareAccess | undefined
const accessOf = (env: Env) => (access ??= cloudflareAccess({ team: env.ACCESS_TEAM, audience: env.ACCESS_AUD, jwks: createLocalJWKSet(JSON.parse(env.ACCESS_JWKS)) }))

export class BoardObject {
  readonly team: Board

  constructor(_state: unknown, env: Env) {
    this.team = board({
      backend,
      url: env.BOARD_URL,
      basePath: MOUNT,
      authenticate: callers(accessOf(env), bearerTokens([{ token: env.OWNER_TOKEN, principal: person(env.OWNER_EMAIL) }])),
    })
  }

  fetch(request: Request): Promise<Response> {
    return this.team.fetch(request)
  }
}

let inspect: InspectorHandler | undefined

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === MOUNT || pathname.startsWith(`${MOUNT}/`)) return env.BOARD.getByName('board').fetch(request)
    inspect ??= inspector({ page, url: env.BOARD_URL, access: accessOf(env), fetch: (sent) => env.BOARD.getByName('board').fetch(sent) })
    return inspect(request)
  },
}
