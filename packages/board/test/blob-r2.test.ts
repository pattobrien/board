import { describe, expect, it } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { http } from '../src/backend-http/index.ts'
import { postgres } from '../src/backend-postgres/index.ts'
import { r2 } from '../src/backend-postgres/blob-r2.ts'
import { bearer, board, BOARD_URL, personToken } from './harness.ts'
import { freshPoolWithTables } from './postgres-harness.ts'
import { bucket } from './r2-bucket.ts'
import { testAuth, testLocal } from './tokens.ts'

const text = async (data: ReadableStream<Uint8Array> | Uint8Array) => (data instanceof Uint8Array ? new TextDecoder().decode(data) : new Response(data).text())

const on = (backend: ReturnType<typeof postgres>) => board({ backend, authenticate: oidcTokens({ ...testAuth, local: testLocal }), url: BOARD_URL })

describe('r2()', () => {
  it('keeps files at their keys, with their types and sizes', async () => {
    const { r2: own, objects } = bucket()
    const store = r2(own)
    await store.put('board/attachments/a', new TextEncoder().encode('hello'), 'text/plain')
    expect([...objects.keys()]).toEqual(['board/attachments/a'])
    const found = await store.get('board/attachments/a')
    expect(found?.contentType).toBe('text/plain')
    expect(await text(found!.data)).toBe('hello')
    expect(await store.head!('board/attachments/a')).toEqual({ size: 5 })
    expect(await store.get('board/attachments/b')).toBeNull()
    expect(await store.head!('board/attachments/b')).toBeNull()
    expect(store.uploadUrl).toBeUndefined()
  })

  it("reads its parent's files where it has none, and writes only to its own bucket", async () => {
    const parent = bucket()
    const child = bucket()
    await r2(parent.r2).put('board/attachments/a', new TextEncoder().encode('from main'), 'text/plain')
    const store = r2(child.r2, { parent: parent.r2 })

    expect(await text((await store.get('board/attachments/a'))!.data)).toBe('from main')
    expect(await store.head!('board/attachments/a')).toEqual({ size: 9 })

    await store.put('board/attachments/b', new TextEncoder().encode('on the branch'), 'text/plain')
    expect([...child.objects.keys()]).toEqual(['board/attachments/b'])
    expect([...parent.objects.keys()]).toEqual(['board/attachments/a'])
    expect(await r2(parent.r2).get('board/attachments/b')).toBeNull()

    await store.put('board/attachments/a', new TextEncoder().encode('the branch'), 'text/plain')
    expect(await text((await store.get('board/attachments/a'))!.data)).toBe('the branch')
    expect(await store.head!('board/attachments/a')).toEqual({ size: 10 })
    expect(new TextDecoder().decode(parent.objects.get('board/attachments/a')!.data)).toBe('from main')
    expect(await store.get('board/attachments/c')).toBeNull()
    expect(await store.head!('board/attachments/c')).toBeNull()
  })

  it("serves a branch's board the files its parent's board uploaded, and keeps the branch's own apart", async () => {
    const pool = await freshPoolWithTables()
    const main = bucket()
    const branch = bucket()
    const before = postgres({ pool, blob: r2(main.r2) })
    const after = postgres({ pool, blob: r2(branch.r2, { parent: main.r2 }) })
    try {
      const old = await on(before).upload({ data: new TextEncoder().encode('before the branch'), name: 'old.txt' })
      const team = on(after)
      expect(await (await team.download(old.id)).text()).toBe('before the branch')
      const fresh = await team.upload({ data: new TextEncoder().encode('on the branch'), name: 'new.txt' })
      expect(await (await team.download(fresh.id)).text()).toBe('on the branch')
      expect(main.objects.has(`board/attachments/${fresh.id}`)).toBe(false)
      expect(branch.objects.has(`board/attachments/${fresh.id}`)).toBe(true)
    } finally {
      await Promise.all([before.close(), after.close()])
    }
  }, 20_000)

  it('refuses a file over 4 MB: it signs no uploads', async () => {
    const backend = postgres({ pool: await freshPoolWithTables(), blob: r2(bucket().r2) })
    const team = on(backend)
    try {
      const remote = board({ backend: http(BOARD_URL, { fetch: bearer((input, init) => team.fetch(new Request(input, init)), () => personToken()) }) }).as(null)
      await expect(remote.upload({ data: new Uint8Array(5 * 1024 * 1024).fill(7), name: 'big.bin' })).rejects.toMatchObject({ code: 'no_direct_uploads' })
    } finally {
      await backend.close()
    }
  }, 20_000)
})
