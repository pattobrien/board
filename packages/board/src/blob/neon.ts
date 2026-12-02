import type { BlobStore } from '../server/blob.ts'

export type NeonOptions = {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  prefix?: string
}

export function neon(options: NeonOptions): BlobStore {
  throw new Error(`neon: not implemented yet (${options.bucket})`)
}
