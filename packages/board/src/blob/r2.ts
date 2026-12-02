import type { BlobStore } from '../server/blob.ts'
import { r2Get, r2Head, r2Put, type R2 } from '../server/r2-blob.ts'

export type R2Options = { parent?: R2 }

export function r2(bucket: R2, options: R2Options = {}): BlobStore {
  const { parent } = options
  return {
    put: (key, data, contentType) => r2Put(bucket, key, data, contentType),
    get: async (key) => (await r2Get(bucket, key)) ?? (parent ? r2Get(parent, key) : null),
    head: async (key) => (await r2Head(bucket, key)) ?? (parent ? r2Head(parent, key) : null),
  }
}
