import { afterAll, describe, expect, it } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { http } from '../src/backend-http/index.ts'
import { postgres } from '../src/backend-postgres/index.ts'
import { neon, type NeonOptions } from '../src/backend-postgres/blob-neon.ts'
import { fakeS3, S3_CREDENTIALS } from './fake-s3.ts'
import { bearer, board, BOARD_URL, personToken } from './harness.ts'
import { freshPoolWithTables } from './postgres-harness.ts'
import { testAuth, testLocal } from './tokens.ts'

const closers: (() => Promise<void>)[] = []
afterAll(async () => {
  await Promise.all(closers.map((close) => close()))
})

async function bucket() {
  const s3 = await fakeS3('board-files')
  closers.push(s3.close)
  const options: NeonOptions = { endpoint: s3.endpoint, bucket: 'board-files', ...S3_CREDENTIALS }
  return { s3, options }
}

const text = async (data: ReadableStream<Uint8Array> | Uint8Array) => (data instanceof Uint8Array ? new TextDecoder().decode(data) : new Response(data).text())

const soon = () => new Date(Date.now() + 60_000)

type Target = { url: string; headers: Record<string, string> }

const upload = (target: Target, body: string, headers: Record<string, string> = {}) =>
  fetch(target.url, { method: 'PUT', headers: { ...target.headers, ...headers }, body }).then(
    (response) => response.status,
  )

const on = (backend: ReturnType<typeof postgres>) => board({ backend, authenticate: oidcTokens({ ...testAuth, local: testLocal }), url: BOARD_URL })

describe('neon()', () => {
  it('keeps files in its bucket under its prefix, with their types and sizes', async () => {
    const { s3, options } = await bucket()
    const store = neon({ ...options, prefix: '/boards/one/' })
    await store.put('board/attachments/a', new TextEncoder().encode('hello'), 'text/plain')
    expect([...s3.objects.keys()]).toEqual(['boards/one/board/attachments/a'])
    const found = await store.get('board/attachments/a')
    expect(found?.contentType).toBe('text/plain')
    expect(await text(found!.data)).toBe('hello')
    expect(await store.head!('board/attachments/a')).toEqual({ size: 5 })
    expect(await store.get('board/attachments/b')).toBeNull()
    expect(await store.head!('board/attachments/b')).toBeNull()
    expect(await neon(options).get('board/attachments/a')).toBeNull()
    await expect(store.put('board/attachments/a', new TextEncoder().encode('HELLO'), 'text/plain')).rejects.toThrow('neon: board/attachments/a is already stored')
    expect(await text((await store.get('board/attachments/a'))!.data)).toBe('hello')
  })

  it('says why the bucket refused it', async () => {
    const { options } = await bucket()
    const wrong = neon({ ...options, secretAccessKey: 'not the secret' })
    await expect(wrong.put('board/attachments/a', new TextEncoder().encode('hello'), 'text/plain')).rejects.toThrow("neon: couldn't store board/attachments/a: 403")
    await expect(wrong.get('board/attachments/a')).rejects.toThrow("neon: couldn't read board/attachments/a: 403")
  })

  it('signs an upload URL for one key, size and type, that never overwrites, until it expires', async () => {
    const { s3, options } = await bucket()
    const store = neon(options)
    const target = await store.uploadUrl!('board/attachments/a', { contentType: 'text/plain', maxBytes: 5, expiresAt: soon() })
    const typed: Target = { ...target, headers: { ...target.headers, 'content-type': 'text/plain' } }
    expect(new URL(target.url).pathname).toBe('/board-files/board/attachments/a')
    expect(target.headers).toEqual({ 'content-type': 'text/plain', 'if-none-match': '*' })

    expect(await upload(typed, 'hello!')).toBe(403)
    expect(await upload(typed, 'hell')).toBe(403)
    expect(await upload(typed, 'hello', { 'content-type': 'text/html' })).toBe(403)
    expect(await upload({ ...typed, url: typed.url.replace('/a?', '/b?') }, 'hello')).toBe(403)
    const { 'if-none-match': _, ...overwriting } = typed.headers
    expect(await upload({ ...typed, headers: overwriting }, 'hello')).toBe(403)
    expect(s3.objects.size).toBe(0)

    expect(await upload(typed, 'hello')).toBe(200)
    expect(await upload(typed, 'HELLO')).toBe(412)
    expect(new TextDecoder().decode(s3.objects.get('board/attachments/a')!.data)).toBe('hello')
    expect(await store.head!('board/attachments/a')).toEqual({ size: 5 })

    const expired = await store.uploadUrl!('board/attachments/b', { contentType: 'text/plain', maxBytes: 5, expiresAt: new Date(Date.now() - 1) })
    expect(await upload({ ...expired, headers: { ...expired.headers, 'content-type': 'text/plain' } }, 'hello')).toBe(403)
    expect(s3.objects.has('board/attachments/b')).toBe(false)

    await expect(store.uploadUrl!('board/attachments/c', { contentType: 'text/plain', maxBytes: 5, expiresAt: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000) })).rejects.toThrow(
      'neon: an upload URL lasts at most 604800 seconds',
    )
  })

  it('stops taking an upload at the second it was signed to expire', async () => {
    const { options } = await bucket()
    const expiresAt = new Date(Math.ceil((Date.now() + 2_000) / 1000) * 1000)
    const target = await neon(options).uploadUrl!('board/attachments/a', { contentType: 'text/plain', maxBytes: 5, expiresAt })
    const url = new URL(target.url)
    const signedAt = url.searchParams.get('X-Amz-Date')!
    const start = Date.UTC(+signedAt.slice(0, 4), +signedAt.slice(4, 6) - 1, +signedAt.slice(6, 8), +signedAt.slice(9, 11), +signedAt.slice(11, 13), +signedAt.slice(13, 15))
    expect(start + Number(url.searchParams.get('X-Amz-Expires')) * 1000).toBe(expiresAt.getTime())
  })

  it("is a Postgres board's store: it keeps its files, and takes one over 4 MB straight from the client", async () => {
    const { s3, options } = await bucket()
    const backend = postgres({ pool: await freshPoolWithTables(), blob: neon({ ...options, prefix: 'main' }) })
    const team = on(backend)
    try {
      const small = await team.upload({ data: new TextEncoder().encode('kept in the bucket'), name: 'note.txt' })
      expect(await (await team.download(small.id)).text()).toBe('kept in the bucket')
      expect(s3.objects.has(`main/board/attachments/${small.id}`)).toBe(true)

      const remote = board({ backend: http(BOARD_URL, { fetch: bearer((input, init) => team.fetch(new Request(input, init)), () => personToken()) }) }).as(null)
      const big = { data: new Uint8Array(5 * 1024 * 1024).fill(7), name: 'big.bin' }
      const landed = await remote.upload(big)
      expect(landed.size).toBe(big.data.byteLength)
      expect(s3.objects.get(`main/board/attachments/${landed.id}`)?.data.byteLength).toBe(big.data.byteLength)
      expect((await (await remote.download(landed.id)).arrayBuffer()).byteLength).toBe(big.data.byteLength)
    } finally {
      await backend.close()
    }
  }, 30_000)
})
