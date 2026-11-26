import type { BlobStore } from './blob.ts'

export type R2 = {
  put(key: string, value: ReadableStream<Uint8Array> | Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; httpMetadata?: { contentType?: string } } | null>
  head(key: string): Promise<{ size: number } | null>
}

export function r2Blob(bucket: R2, prefix: string): BlobStore {
  const at = (key: string) => `${prefix}/${key}`
  return {
    async put(key, data, contentType) {
      await bucket.put(at(key), data, { httpMetadata: { contentType } })
    },
    async get(key) {
      const object = await bucket.get(at(key))
      return object ? { data: object.body, contentType: object.httpMetadata?.contentType ?? 'application/octet-stream' } : null
    },
    async head(key) {
      const object = await bucket.head(at(key))
      return object ? { size: object.size } : null
    },
  }
}
