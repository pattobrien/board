import { describe, expect, it } from 'vitest'
import { HttpError } from '../src/server/errors.ts'
import { r2Blob, type R2 } from '../src/server/r2-blob.ts'

/** An R2 bucket in memory, as far as the blob store uses one: it refuses a put its `if-none-match: *` rules out. */
function bucket() {
  const objects = new Map<string, { data: Uint8Array; contentType: string | undefined }>()
  const r2: R2 = {
    async put(key, value, options) {
      if (options?.onlyIf?.get('if-none-match') === '*' && objects.has(key)) return null
      objects.set(key, { data: value instanceof Uint8Array ? value : new Uint8Array(await new Response(value).arrayBuffer()), contentType: options?.httpMetadata?.contentType })
      return {}
    },
    async get(key) {
      const found = objects.get(key)
      return found ? { body: new Response(found.data.slice()).body!, ...(found.contentType ? { httpMetadata: { contentType: found.contentType } } : {}) } : null
    },
    async head(key) {
      const found = objects.get(key)
      return found ? { size: found.data.byteLength } : null
    },
  }
  return { r2, objects }
}

const SECRET = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))
const URL = 'https://board.example.com/api/board'

const put = (store: ReturnType<typeof r2Blob>, url: string, body: string, type = 'text/plain') =>
  store.upload
    .handle(new Request(url, { method: 'PUT', headers: { 'content-type': type, 'content-length': String(body.length) }, body }), { caller: null, param: url.slice(url.lastIndexOf('/') + 1) })
    .then(
      (response) => response.status,
      (error: unknown) => (error instanceof HttpError ? `${error.status} ${error.code}` : Promise.reject(error)),
    )

describe('files in R2', () => {
  it("keeps each board's files under its own prefix, with their types", async () => {
    const { r2, objects } = bucket()
    const one = r2Blob(r2, { prefix: 'one', secret: SECRET, url: () => URL }).blob
    const two = r2Blob(r2, { prefix: 'two', secret: SECRET, url: () => URL }).blob
    await one.put('board/attachments/a', new TextEncoder().encode('hello'), 'text/plain')
    expect([...objects.keys()]).toEqual(['one/board/attachments/a'])
    const found = await one.get('board/attachments/a')
    expect(found?.contentType).toBe('text/plain')
    expect(await new Response(found!.data as ReadableStream<Uint8Array>).text()).toBe('hello')
    expect(await one.head!('board/attachments/a')).toEqual({ size: 5 })
    expect(await two.get('board/attachments/a')).toBeNull()
    expect(await two.head!('board/attachments/a')).toBeNull()
  })

  it('signs an upload URL for one key, size, and type, until it expires, and only where the board knows its URL', async () => {
    const { r2, objects } = bucket()
    const store = r2Blob(r2, { prefix: 'one', secret: SECRET, url: () => URL })
    const soon = new Date(Date.now() + 60_000)
    const { url } = await store.blob.uploadUrl!('board/attachments/a', { contentType: 'text/plain', maxBytes: 5, expiresAt: soon })
    expect(url.startsWith(`${URL}/attachments/uploads/`)).toBe(true)

    expect(await put(store, url, 'hello!')).toBe('413 too_large')
    expect(await put(store, url, 'hello', 'text/html')).toBe('400 invalid_request')
    expect(await put(store, `${url}x`, 'hello')).toBe('403 upload_refused')
    expect(await put(r2Blob(r2, { prefix: 'one', secret: btoa('another board signed nothing here'), url: () => URL }), url, 'hello')).toBe('403 upload_refused')
    expect(objects.size).toBe(0)
    expect(await put(store, url, 'hello')).toBe(201)
    expect(await put(store, url, 'HELLO')).toBe('409 already_uploaded')
    expect(new TextDecoder().decode(objects.get('one/board/attachments/a')!.data)).toBe('hello')

    const expired = await store.blob.uploadUrl!('board/attachments/b', { contentType: 'text/plain', maxBytes: 5, expiresAt: new Date(Date.now() - 1) })
    expect(await put(store, expired.url, 'hello')).toBe('403 upload_expired')
    expect(objects.has('one/board/attachments/b')).toBe(false)

    const nowhere = r2Blob(r2, { prefix: 'one', secret: SECRET, url: () => null })
    await expect(nowhere.blob.uploadUrl!('board/attachments/c', { contentType: 'text/plain', maxBytes: 5, expiresAt: soon })).rejects.toMatchObject({ status: 501, code: 'no_direct_uploads' })
  })
})
