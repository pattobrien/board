import { neon } from '../../dist/backend-postgres/blob-neon.mjs'

export default {
  async fetch(request, env) {
    const store = neon({ endpoint: env.S3_ENDPOINT, region: env.S3_REGION, bucket: env.S3_BUCKET, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, prefix: 'workerd' })
    const [, verb, ...rest] = new URL(request.url).pathname.split('/')
    const key = rest.join('/')
    if (verb === 'runtime') return Response.json({ userAgent: navigator.userAgent })
    if (verb === 'put') {
      await store.put(key, new Uint8Array(await request.arrayBuffer()), request.headers.get('content-type'))
      return new Response(null, { status: 204 })
    }
    if (verb === 'get') {
      const found = await store.get(key)
      return found ? new Response(found.data, { headers: { 'content-type': found.contentType } }) : new Response(null, { status: 404 })
    }
    if (verb === 'head') return Response.json(await store.head(key))
    if (verb === 'upload-url') {
      const { contentType, maxBytes } = await request.json()
      return Response.json(await store.uploadUrl(key, { contentType, maxBytes, expiresAt: new Date(Date.now() + 60_000) }))
    }
    return new Response('not found', { status: 404 })
  },
}
