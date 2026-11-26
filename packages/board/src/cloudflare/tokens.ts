import type { Authenticate, HostPrincipal } from '../server/auth.ts'

export type BearerToken = { token: string; principal: HostPrincipal }

const TOKEN = /^\S{32,}$/

const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))

function same(a: Uint8Array, b: Uint8Array): boolean {
  let difference = a.length ^ b.length
  for (let index = 0; index < a.length; index++) difference |= a[index]! ^ (b[index] ?? 0)
  return difference === 0
}

export function bearerTokens(tokens: readonly BearerToken[]): Authenticate {
  if (tokens.some(({ token }) => typeof token !== 'string' || !TOKEN.test(token))) throw new TypeError('bearerTokens: a token is at least 32 characters, with no spaces')
  if (new Set(tokens.map(({ token }) => token)).size !== tokens.length) throw new TypeError('bearerTokens: two principals share a token')
  const principals = tokens.map(({ principal }) => principal)
  let digests: Promise<Uint8Array[]> | null = null
  return async ({ credential }) => {
    if (credential === null) return null
    const [given, known] = await Promise.all([digest(credential), (digests ??= Promise.all(tokens.map(({ token }) => digest(token))))])
    let found: HostPrincipal | null = null
    known.forEach((expected, index) => {
      if (same(expected, given)) found = principals[index]!
    })
    return found
  }
}
