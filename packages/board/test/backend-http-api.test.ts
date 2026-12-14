import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { bearer, BOARD_URL, personToken, testBoard } from './harness.ts'

// What `@vercel/board/backend-http` gives a server in front of a board: a handle per request, from
// the package it installs, that reaches the board with the credential its caller sent.

const root = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { exports: Record<string, Record<string, string>> }
const built = async <T,>(file: string) => (await import(pathToFileURL(resolve(root, file)).href)) as T

describe('@vercel/board/backend-http', () => {
  it('resolves to its `node` build in Node, as an app resolves it', () => {
    expect(createRequire(import.meta.url).resolve('@vercel/board/backend-http')).toMatch(/dist\/backend-http\.node\.mjs$/)
  })

  // Each build the package's exports name: Node's, and the one a browser or a worker gets.
  it.each(['node', 'default'])("reaches one board as each caller, with what that caller's fetch sends, on the %s build", async (build) => {
    const { http } = await built<typeof import('../src/backend-http/index.ts')>(pkg.exports['./backend-http']![build]!)
    const { board } = await built<typeof import('../src/server/index.ts')>(pkg.exports['.']![build]!)
    const team = testBoard()
    // A handle for one request: `fetch` adds the bearer that request came with, and nothing else does.
    const handleFor = (token: string) => board({ backend: http(BOARD_URL, { fetch: bearer((input, init) => team.fetch(new Request(input, init)), token) }) }).as(null)
    const julian = handleFor(await personToken('u_julian'))
    const ada = handleFor(await personToken('u_ada'))

    const posted = await julian.post('dev', 'deploy failed')
    await ada.reply(posted.id, 'rolled back')
    expect([(await julian.me()).principal, (await ada.me()).principal]).toEqual(['vercel:user:u_julian', 'vercel:user:u_ada'])
    // The board verified each token itself, so each write is its caller's.
    const thread = await ada.thread(posted.id)
    expect([thread.message.by.principal, ...thread.replies.map((reply) => reply.by.principal)]).toEqual(['vercel:user:u_julian', 'vercel:user:u_ada'])
  })
})
