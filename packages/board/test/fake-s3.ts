import { AwsV4Signer } from 'aws4fetch'
import { serve } from './http.ts'

export const S3_CREDENTIALS = { accessKeyId: 'neon-token-id', secretAccessKey: 'neon-s3-secret', region: 'us-east-2' }

const denied = (message: string) => new Response(`<Error><Code>AccessDenied</Code><Message>${message}</Message></Error>`, { status: 403 })

const signedPart = (authorization: string, name: string) => new RegExp(`${name}=([^,]+)`).exec(authorization)?.[1] ?? ''

async function verified(request: Request): Promise<Response | null> {
  const url = new URL(request.url)
  const presigned = url.searchParams.get('X-Amz-Signature')
  const authorization = request.headers.get('authorization') ?? ''
  const credential = presigned === null ? signedPart(authorization, 'Credential') : (url.searchParams.get('X-Amz-Credential') ?? '')
  if (credential.split('/')[0] !== S3_CREDENTIALS.accessKeyId) return denied('unknown access key')
  const datetime = (presigned === null ? request.headers.get('x-amz-date') : url.searchParams.get('X-Amz-Date')) ?? ''
  const signedHeaders = (presigned === null ? signedPart(authorization, 'SignedHeaders') : (url.searchParams.get('X-Amz-SignedHeaders') ?? '')).split(';')
  const headers = new Headers()
  for (const name of signedHeaders) if (name !== 'host' && request.headers.has(name)) headers.set(name, request.headers.get(name)!)
  if (presigned !== null) url.searchParams.delete('X-Amz-Signature')
  const signer = new AwsV4Signer({
    ...S3_CREDENTIALS,
    service: 's3',
    method: request.method,
    url: url.toString(),
    headers,
    datetime,
    signQuery: presigned !== null,
    allHeaders: true,
  })
  const expected = await signer.sign()
  if (presigned === null) {
    if (expected.headers.get('authorization') !== authorization) return denied('signature does not match')
    return null
  }
  if (expected.url.searchParams.get('X-Amz-Signature') !== presigned) return denied('signature does not match')
  const at = Date.UTC(+datetime.slice(0, 4), +datetime.slice(4, 6) - 1, +datetime.slice(6, 8), +datetime.slice(9, 11), +datetime.slice(11, 13), +datetime.slice(13, 15))
  if (Date.now() >= at + Number(url.searchParams.get('X-Amz-Expires')) * 1000) return denied('request has expired')
  return null
}

export async function fakeS3(bucket: string) {
  const objects = new Map<string, { data: Uint8Array; contentType: string }>()
  const server = await serve(async (request) => {
    const refusal = await verified(request)
    if (refusal) return refusal
    const path = decodeURIComponent(new URL(request.url).pathname)
    if (!path.startsWith(`/${bucket}/`)) return new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 })
    const key = path.slice(bucket.length + 2)
    const found = objects.get(key)
    if (request.method === 'PUT') {
      if (request.headers.get('if-none-match') === '*' && found) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 })
      objects.set(key, { data: new Uint8Array(await request.arrayBuffer()), contentType: request.headers.get('content-type') ?? 'binary/octet-stream' })
      return new Response(null, { status: 200 })
    }
    if (!found) return new Response(request.method === 'HEAD' ? null : '<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    const headers = { 'content-type': found.contentType, 'content-length': String(found.data.byteLength) }
    return new Response(request.method === 'HEAD' ? null : found.data.slice(), { headers })
  })
  return { endpoint: server.origin, objects, close: server.close }
}
