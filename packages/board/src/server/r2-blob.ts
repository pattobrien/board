import type { BackendRoute } from './backend.ts'
import type { BlobStore } from './blob.ts'
import { badRequest, HttpError } from './errors.ts'
import { ATTACHMENT_BYTES_MAX } from '../contract/schemas.ts'

export type R2 = {
  put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array,
    options?: { httpMetadata?: { contentType?: string }; onlyIf?: Headers },
  ): Promise<object | null>
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; httpMetadata?: { contentType?: string } } | null>
  head(key: string): Promise<{ size: number } | null>
}

export type R2BlobOptions = {
  prefix: string
  secret: string
  url(): string | null
}

type Ticket = { key: string; type: string; max: number; expires: number }

export async function r2Put(bucket: R2, key: string, data: Uint8Array, contentType: string): Promise<void> {
  await bucket.put(key, data, { httpMetadata: { contentType } })
}

export async function r2Get(bucket: R2, key: string): ReturnType<BlobStore['get']> {
  const object = await bucket.get(key)
  return object ? { data: object.body, contentType: object.httpMetadata?.contentType ?? 'application/octet-stream' } : null
}

export async function r2Head(bucket: R2, key: string): Promise<{ size: number } | null> {
  const object = await bucket.head(key)
  return object ? { size: object.size } : null
}

const UPLOADS = '/attachments/uploads'

const encoded = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const decoded = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))

export function r2Blob(bucket: R2, options: R2BlobOptions): { blob: BlobStore; upload: BackendRoute } {
  const at = (key: string) => `${options.prefix}/${key}`
  let signing: Promise<CryptoKey> | null = null
  const key = () => (signing ??= crypto.subtle.importKey('raw', decoded(options.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']))

  async function signed(ticket: Ticket): Promise<string> {
    const body = encoded(new TextEncoder().encode(JSON.stringify(ticket)))
    const signature = await crypto.subtle.sign('HMAC', await key(), new TextEncoder().encode(body))
    return `${body}.${encoded(new Uint8Array(signature))}`
  }

  async function opened(text: string): Promise<Ticket | null> {
    const [body, signature, ...rest] = text.split('.')
    if (!body || !signature || rest.length > 0) return null
    try {
      if (!(await crypto.subtle.verify('HMAC', await key(), decoded(signature), new TextEncoder().encode(body)))) return null
      return JSON.parse(new TextDecoder().decode(decoded(body)))
    } catch {
      return null
    }
  }

  const blob: BlobStore = {
    put: (key, data, contentType) => r2Put(bucket, at(key), data, contentType),
    get: (key) => r2Get(bucket, at(key)),
    head: (key) => r2Head(bucket, at(key)),
    async uploadUrl(key, { contentType, maxBytes, expiresAt }) {
      const url = options.url()
      if (url === null)
        throw new HttpError(501, 'no_direct_uploads', `this board doesn't know its own URL, so files are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB: pass board({ url })`)
      return { url: `${url}${UPLOADS}/${await signed({ key, type: contentType, max: maxBytes, expires: expiresAt.getTime() })}`, headers: {} }
    },
  }

  const upload: BackendRoute = {
    method: 'PUT',
    path: `${UPLOADS}/:ticket`,
    async handle(request, { param }) {
      const ticket = param === null ? null : await opened(param)
      if (!ticket) throw new HttpError(403, 'upload_refused', "this isn't an upload URL this board signed")
      if (Date.now() >= ticket.expires) throw new HttpError(403, 'upload_expired', 'this upload URL has expired: start the upload again')
      if (request.headers.get('content-type') !== ticket.type) throw badRequest(`content-type: this upload was signed for ${ticket.type}`)
      const length = Number(request.headers.get('content-length') ?? Number.NaN)
      if (!request.body || !Number.isSafeInteger(length) || length <= 0) throw new HttpError(411, 'length_required', 'an upload says its size in content-length')
      if (length > ticket.max) throw new HttpError(413, 'too_large', `this upload was signed for ${ticket.max} bytes`)
      const stored = await bucket.put(at(ticket.key), request.body, { httpMetadata: { contentType: ticket.type }, onlyIf: new Headers({ 'if-none-match': '*' }) })
      if (stored === null) throw new HttpError(409, 'already_uploaded', 'this upload already has its file')
      return Response.json({ ok: true }, { status: 201 })
    },
  }

  return { blob, upload }
}
