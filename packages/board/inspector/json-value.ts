const CTRL_RE = /[\p{Cc}\u2028\u2029]/u
const CTRL_GLOBAL_RE = /[\p{Cc}\u2028\u2029]/gu
const UUID_RE = /^([a-z][a-z0-9_-]{0,16}-)?([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PREFIXED_DIGEST_RE = /^(sha256:|sha512:|md5:)([0-9a-f]{12,128})$/i
const HEX_DIGEST_RE = /^(?=.*[a-f])[0-9a-f]{12,128}$/i
const CTRL_LABELS: Record<string, string> = { '\r': 'CR', '\b': 'BS', '\x1b': 'ESC' }

const isJsonNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)
const isPlainObject = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Shorten opaque machine identifiers (UUIDs, prefixed digests, hex hashes) without truncating decimal timestamps. */
export function shortToken(value: string): { shown: string; shortened: boolean } {
  const m = UUID_RE.exec(value) ?? PREFIXED_DIGEST_RE.exec(value)
  if (m) return { shown: `${m[1] ?? ''}${m[2]!.slice(0, m[0].includes('-') ? 8 : 7)}…`, shortened: true }
  if (HEX_DIGEST_RE.test(value)) return { shown: `${value.slice(0, 7)}…`, shortened: true }
  return { shown: value, shortened: false }
}

/** True for unbroken non-whitespace, non-control tokens suited to middle truncation. */
export const isCollapsibleToken = (value: string): boolean => value.length > 32 && !/\s/u.test(value) && !CTRL_RE.test(value)

/** Split a token on Unicode code-point boundaries into an elidable prefix and short fixed tail (<=10 code points). */
export function tokenParts(value: string): { prefix: string; suffix: string } {
  let slice = value.length > 30 ? value.slice(-21) : value
  // Drop a leading lone low surrogate if the fixed tail slice landed inside a surrogate pair.
  if (slice !== value && slice.charCodeAt(0) >= 0xdc00 && slice.charCodeAt(0) <= 0xdfff) slice = slice.slice(1)
  const chars = Array.from(slice)
  const n = value.length > 30 ? 10 : Math.min(10, Math.floor(chars.length / 3))
  const suffix = chars.slice(-n).join('')
  return { prefix: value.slice(0, value.length - suffix.length), suffix }
}

const LITERAL_RE = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/

/** Format a bare string, quoting it only when it would read as another JSON literal or empty. */
export const formatString = (value: string): string => (!value || LITERAL_RE.test(value) ? JSON.stringify(value) : value)

/**
 * True when a multi-line string contains common Markdown constructs (opt-in `markdown` tab).
 * Strictly linear-time and bounded to a 2 KiB prefix so adversarial inputs cannot stall render.
 */
export function looksLikeMarkdown(value: string): boolean {
  if (value.length < 12 || value.length > 100_000) return false
  const sample = value.length > 2048 ? value.slice(0, 2048) : value
  if (!sample.includes('\n')) return false
  for (const line of sample.split('\n')) {
    const s = line.trimStart()
    if (!s) continue
    if (/^(?:#{1,6} |[-*+] |\d+\. |```|> )/.test(s)) return true
    if (hasDelimitedPair(s)) return true
    const linkMid = s.indexOf('](http')
    if (linkMid > 1) {
      const open = s.lastIndexOf('[', linkMid - 1)
      const close = s.indexOf(')', linkMid + 6)
      if (open !== -1 && close > linkMid + 6) return true
    }
  }
  return false
}

function hasDelimitedPair(line: string): boolean {
  let bold = false
  const backticks = new Set<number>()
  for (const match of line.matchAll(/\*{2,}|`+/g)) {
    const run = match[0]
    if (run[0] === '`') {
      if (backticks.has(run.length)) return true
      backticks.add(run.length)
    } else {
      if (bold && /\S/.test(line.charAt(match.index - 1))) return true
      if (/\S/.test(line.charAt(match.index + run.length))) bold = true
    }
  }
  return false
}

const sigDigits = (s: string) => s.split(/[eE]/, 1)[0]!.replace(/[-.]/g, '').replace(/^0+|0+$/g, '')

function hasLossyNumber(text: string): boolean {
  for (const [, raw] of text.matchAll(/"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g)) {
    if (!raw) continue
    const n = Number(raw)
    if (!isJsonNumber(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return true
    const sig = sigDigits(raw)
    if (n === 0 ? sig.length > 0 : sig.length > 15 && sigDigits(n.toPrecision(Math.min(sig.length, 21))) !== sig) return true
  }
  return false
}

/** Parse complete JSON object/array strings only when every number survives IEEE-754 without precision loss. */
export function structuredString(value: string): object | null {
  if (value.length > 512_000) return null
  const text = value.trim()
  if (!text.startsWith('{') && !text.startsWith('[')) return null
  try {
    if (hasLossyNumber(text)) return null
    const parsed: unknown = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export const hasEscapes = (value: string) => /["\\]/.test(value) || CTRL_RE.test(value)

export const escapedString = (value: string): string =>
  JSON.stringify(value).replace(CTRL_GLOBAL_RE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

type StringPart = { kind: 'text'; text: string } | { kind: 'control'; text: string; original: string }

/** Normalize line breaks for display only. Copy always uses the original string. */
export function readableStringParts(value: string): StringPart[] {
  const text = value.replace(/\r\n|[\u2028\u2029]/g, '\n')
  const parts: StringPart[] = []
  let start = 0
  for (const match of text.matchAll(/(?!\n|\t)[\p{Cc}]/gu)) {
    const c = match[0]
    if (match.index > start) parts.push({ kind: 'text', text: text.slice(start, match.index) })
    const label = CTRL_LABELS[c] ?? `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
    parts.push({ kind: 'control', text: label, original: c })
    start = match.index + 1
  }
  if (start < text.length) parts.push({ kind: 'text', text: text.slice(start) })
  return parts
}

const countLabel = (isArray: boolean, n: number) =>
  isArray ? `[ ${n} ${n === 1 ? 'item' : 'items'} ]` : n ? `{ ${n} ${n === 1 ? 'field' : 'fields'} }` : '{}'

function keysPreview(keys: readonly string[]): string | null {
  for (let n = Math.min(6, keys.length); n > 0; n--) {
    const names = keys.slice(0, n).join(', ')
    if (names.length <= 48) return `{ ${names}${n < keys.length ? ', …' : ''} }`
  }
  return null
}

/** Cheap summary for collapsed prose footnotes (never reads field values). */
export function collectionPreview(value: object): string {
  if (Array.isArray(value)) return countLabel(true, value.length)
  const keys = Object.keys(value)
  return keysPreview(keys) ?? countLabel(false, keys.length)
}

export type InlinePart = { kind: 'key' | 'string' | 'number' | 'boolean' | 'null' | 'punct'; text: string; title?: string }
export type CollectionSummary = { inline: InlinePart[] | null; keys: string | null; count: string }

/** Single-pass summary for closed collection rows; skips inline traversal when >6 entries. */
export function collectionSummary(value: object, maxChars = 180): CollectionSummary {
  const isArray = Array.isArray(value)
  const keys = isArray ? null : Object.keys(value)
  const len = isArray ? value.length : keys!.length
  return {
    inline: len <= 6 ? inlineParts(value, maxChars) : null,
    keys: keys ? keysPreview(keys) : null,
    count: countLabel(isArray, len),
  }
}

/** Bounded inline preview for small plain objects and dense arrays. */
export function inlineParts(value: unknown, maxChars = 480): InlinePart[] | null {
  const parts: InlinePart[] = []
  let budget = 24
  const push = (kind: InlinePart['kind'], text: string, title?: string) =>
    (maxChars -= text.length) >= 0 && (parts.push(title ? { kind, text, title } : { kind, text }), true)

  function visit(v: unknown, depth: number): boolean {
    if (--budget < 0 || depth > 3) return false
    if (v === null) return push('null', 'null')
    if (typeof v === 'boolean') return push('boolean', String(v))
    if (typeof v === 'number') return isJsonNumber(v) && push('number', String(v))
    if (typeof v === 'string') {
      if (v.length > 80 || CTRL_RE.test(v) || structuredString(v) !== null) return false
      const { shortened, shown } = shortToken(v)
      return push('string', JSON.stringify(shown), shortened ? v : undefined)
    }
    if (typeof v !== 'object') return false
    const array = Array.isArray(v)
    if (!array && !isPlainObject(v)) return false
    const keys = Object.keys(v)
    if (keys.length > 6 || (array && (v.length > 6 || keys.length !== v.length))) return false
    if (!keys.length) return push('punct', array ? '[]' : '{}')
    if (!push('punct', array ? '[' : '{ ')) return false
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!
      if (i && !push('punct', ', ')) return false
      if (array ? key !== String(i) : !push('key', `${key}: `)) return false
      const d = Object.getOwnPropertyDescriptor(v, key)
      if (!d || !('value' in d) || !visit(d.value, depth + 1)) return false
    }
    return push('punct', array ? ']' : ' }')
  }
  return visit(value, 0) ? parts : null
}

/** Refuse JSON.stringify copies that would silently drop fields, fill holes, or coerce numbers. */
export function jsonCopyText(value: unknown): string | null {
  const ancestors = new Set<object>()
  function supported(v: unknown): boolean {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return true
    if (typeof v === 'number') return isJsonNumber(v)
    if (typeof v !== 'object' || ancestors.has(v) || ancestors.size >= 512) return false
    const array = Array.isArray(v)
    if (array ? Object.getPrototypeOf(v) !== Array.prototype : !isPlainObject(v)) return false
    const keys = Reflect.ownKeys(v)
    if (array && keys.length !== v.length + 1) return false
    ancestors.add(v)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!
      if (array && key === 'length') continue
      if (typeof key !== 'string' || (array && key !== String(i))) return false
      const d = Object.getOwnPropertyDescriptor(v, key)
      if (!d?.enumerable || !('value' in d) || !supported(d.value)) return false
    }
    ancestors.delete(v)
    return true
  }
  try {
    return supported(value) ? JSON.stringify(value, null, 2) : null
  } catch {
    return null
  }
}
