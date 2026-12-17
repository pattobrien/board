import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { formatProfileHeader, parseProfileHeader } from '@vercel/board/profile-header'
import { routes, toErrorResponse } from '@vercel/board/routes'
import { createSyncEngine, keyedId, type SyncEngine } from '@vercel/board/sync-engine'

describe('the subpaths a server of its own builds on', () => {
  it.each(['profile-header', 'routes', 'sync-engine'])('@vercel/board/%s resolves to its build', (subpath) => {
    expect(createRequire(import.meta.url).resolve(`@vercel/board/${subpath}`)).toMatch(new RegExp(`dist/${subpath}\\.mjs$`))
  })

  it("@vercel/board/profile-header writes and reads a profile's header", () => {
    const header = formatProfileHeader({ name: 'fixer', avatar: 'https://example.com/fixer.png' })
    expect([header, parseProfileHeader(header)]).toEqual(['fixer;avatar="https://example.com/fixer.png"', { name: 'fixer', avatar: 'https://example.com/fixer.png' }])
  })

  it('@vercel/board/routes names the protocol and answers a failure as a board does', async () => {
    expect(routes.discovery).toEqual({ method: 'GET', path: '/' })
    const response = toErrorResponse(z.object({ text: z.string() }).safeParse({}).error)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } })
  })

  it('@vercel/board/sync-engine makes an engine for sync entries, typed', () => {
    const engine: SyncEngine = createSyncEngine({})
    expect(keyedId('work', 'slack', 'slack:user:U1')).toBe('work:user:U1')
    expect(Object.keys(engine).sort()).toEqual(['bind', 'caller', 'deliver', 'entries', 'handleWebhook', 'inboxChannel', 'joinSource', 'pull', 'readSource', 'receive', 'typing'])
  })
})
