import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import type { Authenticate } from '../server/auth.ts'
import { forbidden, unauthorized } from '../server/errors.ts'
import { loginOf, personOf } from './principals.ts'

export const ACCESS_HEADER = 'cf-access-jwt-assertion'

export type CloudflareAccessOptions = {
  /** The Zero Trust team's name (`acme` for `acme.cloudflareaccess.com`), or its whole domain. */
  team: string
  /** The Access application's AUD tag. */
  audience: string
  jwks?: JWTVerifyGetKey
}

export type AccessVisitor = { login: string; assertion: string }

export type CloudflareAccess = Authenticate & {
  visitor(headers: Headers): Promise<AccessVisitor | null>
}

const TEAM = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/

export function cloudflareAccess(options: CloudflareAccessOptions): CloudflareAccess {
  const team = options.team.toLowerCase()
  if (!TEAM.test(team)) throw new TypeError(`cloudflareAccess: team is a Zero Trust team's name or domain, like acme, got ${JSON.stringify(options.team)}`)
  if (typeof options.audience !== 'string' || options.audience === '') throw new TypeError("cloudflareAccess: audience is the Access application's AUD tag")
  const issuer = `https://${team.includes('.') ? team : `${team}.cloudflareaccess.com`}`
  let keys = options.jwks ?? null

  async function visitor(headers: Headers): Promise<AccessVisitor | null> {
    const assertion = headers.get(ACCESS_HEADER)
    if (assertion === null || assertion === '') return null
    keys ??= createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`))
    let email: unknown
    try {
      const { payload } = await jwtVerify(assertion, keys, { issuer, audience: options.audience, algorithms: ['RS256'] })
      email = payload.email
    } catch (error) {
      throw unauthorized(`invalid Cloudflare Access assertion: ${(error as Error).message}`)
    }
    const login = loginOf(email)
    if (login === null) throw forbidden('this Cloudflare Access assertion names no person: a service token, or an email a principal ID cannot hold')
    return { login, assertion }
  }

  const authenticate: Authenticate = async (request) => {
    const found = await visitor(request.headers)
    if (found === null) return null
    const site = request.headers.get('sec-fetch-site')
    const origin = request.headers.get('origin')
    if ((site !== null && site !== 'same-origin' && site !== 'none') || (origin !== null && origin !== new URL(request.audience).origin))
      throw forbidden("a page on another site can't act as you on this board")
    return personOf(found.login)
  }
  return Object.assign(authenticate, { visitor })
}
