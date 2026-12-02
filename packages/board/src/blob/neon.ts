import { AwsClient } from 'aws4fetch'
import type { BlobStore } from '../server/blob.ts'

export type NeonOptions = {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  prefix?: string
}

const PRESIGNED_SECONDS_MAX = 7 * 24 * 60 * 60

const WRITE_ONCE = { 'if-none-match': '*' }

const uploadHeaders = (contentType: string, maxBytes: number) => {
  const sent = { 'content-type': contentType, ...WRITE_ONCE }
  return { sent, signed: { ...sent, 'content-length': String(maxBytes) } }
}

const amzDate = (seconds: number) => new Date(seconds * 1000).toISOString().replace(/[:-]|\.\d{3}/g, '')

async function refused(response: Response, what: string): Promise<never> {
  const body = (await response.text().catch(() => '')).slice(0, 300)
  throw new Error(`neon: ${what}: ${response.status} ${body || response.statusText}`)
}

export function neon(options: NeonOptions): BlobStore {
  const client = new AwsClient({ accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey, service: 's3', region: options.region })
  const bucket = `${options.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(options.bucket)}`
  const prefix = options.prefix ? `${options.prefix.replace(/^\/+|\/+$/g, '')}/` : ''
  const at = (key: string) => new URL(`${bucket}/${(prefix + key).split('/').map(encodeURIComponent).join('/')}`)

  return {
    async put(key, data, contentType) {
      const response = await client.fetch(at(key), { method: 'PUT', headers: { 'content-type': contentType, ...WRITE_ONCE }, body: data.slice() })
      if (response.status === 412) throw new Error(`neon: ${key} is already stored, and files are never overwritten`)
      if (!response.ok) await refused(response, `couldn't store ${key}`)
    },
    async get(key) {
      const response = await client.fetch(at(key), { method: 'GET' })
      if (response.status === 404) return null
      if (!response.ok) await refused(response, `couldn't read ${key}`)
      return { data: response.body ?? new Uint8Array(), contentType: response.headers.get('content-type') ?? 'application/octet-stream' }
    },
    async head(key) {
      const response = await client.fetch(at(key), { method: 'HEAD' })
      if (response.status === 404) return null
      if (!response.ok) await refused(response, `couldn't find ${key}`)
      const size = Number(response.headers.get('content-length'))
      if (!Number.isSafeInteger(size)) throw new Error(`neon: ${key} has no content-length`)
      return { size }
    },
    async uploadUrl(key, { contentType, maxBytes, expiresAt }) {
      const end = Math.floor(expiresAt.getTime() / 1000)
      const start = Math.min(Math.floor(Date.now() / 1000), end - 1)
      if (end - start > PRESIGNED_SECONDS_MAX) throw new Error(`neon: an upload URL lasts at most ${PRESIGNED_SECONDS_MAX} seconds`)
      const url = at(key)
      url.searchParams.set('X-Amz-Expires', String(end - start))
      const { sent, signed } = uploadHeaders(contentType, maxBytes)
      const request = await client.sign(url, { method: 'PUT', headers: signed, aws: { signQuery: true, allHeaders: true, datetime: amzDate(start) } })
      return { url: request.url, headers: sent }
    },
  }
}
