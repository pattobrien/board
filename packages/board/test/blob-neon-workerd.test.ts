import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createTestHarness, type TestHarness } from 'wrangler'
import { fakeS3, S3_CREDENTIALS } from './fake-s3.ts'

let s3: Awaited<ReturnType<typeof fakeS3>>
let server: TestHarness

beforeAll(async () => {
  s3 = await fakeS3('board-files')
  server = createTestHarness({
    root: fileURLToPath(new URL('./workerd', import.meta.url)),
    workers: [{
      configPath: './neon-wrangler.jsonc',
      vars: { S3_ENDPOINT: s3.endpoint, S3_REGION: S3_CREDENTIALS.region, S3_BUCKET: 'board-files', S3_ACCESS_KEY_ID: S3_CREDENTIALS.accessKeyId },
      secrets: { S3_SECRET_ACCESS_KEY: S3_CREDENTIALS.secretAccessKey },
    }],
  })
  await server.listen()
}, 120_000)

afterAll(async () => {
  await server?.close()
  await s3?.close()
})

it('keeps, reads and signs uploads for files in workerd, with no Node APIs', async () => {
  expect(await (await server.fetch('/runtime')).json()).toEqual({ userAgent: 'Cloudflare-Workers' })

  expect((await server.fetch('/put/board/attachments/a', { method: 'PUT', body: 'from a worker', headers: { 'content-type': 'text/plain' } })).status).toBe(204)
  expect(new TextDecoder().decode(s3.objects.get('workerd/board/attachments/a')!.data)).toBe('from a worker')
  const read = await server.fetch('/get/board/attachments/a')
  expect(read.headers.get('content-type')).toBe('text/plain')
  expect(await read.text()).toBe('from a worker')
  expect(await (await server.fetch('/head/board/attachments/a')).json()).toEqual({ size: 13 })
  expect((await server.fetch('/get/board/attachments/b')).status).toBe(404)

  const target = (await (await server.fetch('/upload-url/board/attachments/b', { method: 'POST', body: JSON.stringify({ contentType: 'text/plain', maxBytes: 5 }) })).json()) as {
    url: string
    headers: Record<string, string>
  }
  const put = (body: string) => fetch(target.url, { method: 'PUT', headers: { ...target.headers, 'content-type': 'text/plain' }, body }).then((response) => response.status)
  expect(await put('hello')).toBe(200)
  expect(await put('HELLO')).toBe(412)
  expect(new TextDecoder().decode(s3.objects.get('workerd/board/attachments/b')!.data)).toBe('hello')
}, 60_000)
