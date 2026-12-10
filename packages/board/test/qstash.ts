import { createHash } from 'node:crypto'
import { SignJWT } from 'jose'
import { serve } from './http.ts'

/**
 * QStash's API on a real local server, for `QSTASH_URL`: it takes what `token` publishes, once per
 * deduplication ID, and holds each message until `fire` delivers the due ones.
 */
export async function fakeQStash(token: string, closers: (() => Promise<void>)[]) {
  const held: { url: string; body: string; notBefore: number }[] = []
  const published = new Set<string>()
  const server = await serve(async (request) => {
    const url = request.url.split('/v2/publish/')[1]
    if (request.method !== 'POST' || !url) return new Response('not found', { status: 404 })
    if (request.headers.get('authorization') !== `Bearer ${token}`) return new Response('unauthorized', { status: 401 })
    const id = request.headers.get('upstash-deduplication-id') ?? String(published.size)
    if (!published.has(id)) held.push({ url, body: await request.text(), notBefore: Number(request.headers.get('upstash-not-before') ?? 0) * 1000 })
    published.add(id)
    return Response.json({ messageId: id })
  })
  closers.push(server.close)
  return {
    origin: server.origin,
    held,
    /**
     * Delivers every message due by now to `route`, as QStash does: the body it was given, under a
     * signature made with `key` for the URL it was published to, or for `signedFor`. A message
     * the route refuses stays held. Answers each delivery's status.
     */
    async fire(route: (request: Request) => Promise<Response>, key: string, signedFor?: string) {
      const statuses: number[] = []
      for (const message of held.filter((m) => m.notBefore <= Date.now())) {
        const signature = await new SignJWT({ body: createHash('sha256').update(message.body).digest('base64url') })
          .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
          .setIssuer('Upstash')
          .setSubject(signedFor ?? message.url)
          .setExpirationTime('5m')
          .sign(new TextEncoder().encode(key))
        const response = await route(new Request(message.url, { method: 'POST', headers: { 'upstash-signature': signature }, body: message.body }))
        if (response.ok) held.splice(held.indexOf(message), 1)
        statuses.push(response.status)
      }
      return statuses
    },
  }
}
