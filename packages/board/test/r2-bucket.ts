import type { R2 } from '../src/server/r2-blob.ts'

/** An R2 bucket in memory, as far as the blob store uses one: it refuses a put its `if-none-match: *` rules out. */
export function bucket() {
  const objects = new Map<string, { data: Uint8Array; contentType: string | undefined }>()
  const r2: R2 = {
    async put(key, value, options) {
      if (options?.onlyIf?.get('if-none-match') === '*' && objects.has(key)) return null
      objects.set(key, { data: value instanceof Uint8Array ? value : new Uint8Array(await new Response(value).arrayBuffer()), contentType: options?.httpMetadata?.contentType })
      return {}
    },
    async get(key) {
      const found = objects.get(key)
      return found ? { body: new Response(found.data.slice()).body!, ...(found.contentType ? { httpMetadata: { contentType: found.contentType } } : {}) } : null
    },
    async head(key) {
      const found = objects.get(key)
      return found ? { size: found.data.byteLength } : null
    },
  }
  return { r2, objects }
}
