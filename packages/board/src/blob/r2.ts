import type { BlobStore } from '../server/blob.ts'
import type { R2 } from '../server/r2-blob.ts'

export type R2Options = { parent?: R2 }

export function r2(bucket: R2, options: R2Options = {}): BlobStore {
  throw new Error(`r2: not implemented yet (${typeof bucket}, ${typeof options})`)
}
