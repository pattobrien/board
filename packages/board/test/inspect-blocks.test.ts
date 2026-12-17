import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BlockCard } from '../inspector/blocks.tsx'
import { escapedString, formatString, inlineParts, isCollapsibleToken, jsonCopyText, looksLikeMarkdown, readableStringParts, shortToken, structuredString, tokenParts } from '../inspector/json-value.ts'

function card(data: Record<string, unknown>, collapsedByDefault = false) {
  const block = { schema: 'example.run', version: 1, data }
  return renderToStaticMarkup(createElement(BlockCard, { block, collapsedByDefault, registry: false, schema: undefined }))
}

describe('strings in a block', () => {
  it('keeps tabs and line breaks readable and names the controls that would change the display', () => {
    const original = 'a\tb\nc\r\nd\u2028e\u2029f\r\b\x1b\x00\x7f\x9f!'
    const parts = readableStringParts(original)
    expect(parts.map((part) => part.text).join('')).toBe('a\tb\nc\nd\ne\nfCRBSESCU+0000U+007FU+009F!')
    expect(parts.filter((part) => part.kind === 'control').map((part) => part.original)).toEqual(['\r', '\b', '\x1b', '\x00', '\x7f', '\x9f'])
    const literal = escapedString(original)
    expect(literal).not.toMatch(/[\p{Cc}\u2028\u2029]/u)
    expect(JSON.parse(literal)).toBe(original)
  })

  it('recognizes only complete lossless object and array documents within the parse budget', () => {
    expect(structuredString(' \n {"a":[1, false]}\t')).toEqual({ a: [1, false] })
    expect(structuredString('[]'.padEnd(512_000))).toEqual([])
    // >53-bit integers, non-finite numbers, underflow, precision-losing decimals, and huge zero exponents stay safe strings.
    expect(structuredString('{"order":{"id":9007199254740993}}')).toBeNull()
    expect(structuredString('{"order":{"id":9007199254740993e0}}')).toBeNull()
    expect(structuredString('{"order":{"id":9007199254740993.0}}')).toBeNull()
    expect(structuredString('{"huge":1e400}')).toBeNull()
    expect(structuredString('[0e1000000000]')).toEqual([0])
    expect(structuredString('[1e-400]')).toBeNull()
    expect(structuredString('[9007199254740991.9]')).toBeNull()
    expect(structuredString('[1.00000000000000001]')).toBeNull()
    expect(structuredString('{"id":"9007199254740993"}')).toEqual({ id: '9007199254740993' })
    for (const text of ['[]'.padEnd(512_001), '[] trailing', '{"a":', '{hello}', '42', 'false', 'null', '"[1]"']) {
      expect(structuredString(text)).toBeNull()
    }
  })

  it('splits long unbroken tokens into an elidable prefix and preserved suffix for middle truncation', () => {
    const path = '/Users/wycats/Code/board/packages/board/inspector/blocks.tsx'
    expect(isCollapsibleToken(path)).toBe(true)
    expect(isCollapsibleToken('short-id')).toBe(false)
    expect(isCollapsibleToken('a sentence with spaces that is longer than 32 chars')).toBe(false)
    const parts = tokenParts(path)
    expect(parts.prefix + parts.suffix).toBe(path)
    expect(parts.suffix.length).toBeLessThanOrEqual(10)
    expect(parts.suffix).toContain('blocks.tsx')

    // Never bisect surrogate pairs / emoji on token split
    const emojiToken = 'prefix-😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀-end'
    const emojiParts = tokenParts(emojiToken)
    expect(emojiParts.prefix + emojiParts.suffix).toBe(emojiToken)
    expect(emojiParts.prefix).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(emojiParts.suffix).not.toMatch(/^[\uDC00-\uDFFF]/)

    const html = card({ path })
    expect(html).toContain('jv-token-prefix')
    expect(html).toContain('jv-token-suffix')
    expect(html).toContain('aria-label="Show full string"')
  })

  it('shortens UUIDs and hex digests with an ellipsis without truncating decimal timestamps', () => {
    expect(shortToken('assign-4635c470-a502-406d-b65a-9b9987f47004')).toEqual({ shown: 'assign-4635c470…', shortened: true })
    expect(shortToken('sha256:886e1234567890abcdef')).toEqual({ shown: 'sha256:886e123…', shortened: true })
    expect(shortToken('abcde123456789')).toEqual({ shown: 'abcde12…', shortened: true })
    expect(shortToken('1765652086828')).toEqual({ shown: '1765652086828', shortened: false })
    expect(shortToken('202612131114')).toEqual({ shown: '202612131114', shortened: false })
  })

  it('quotes literal-looking strings and treats JSON strings as closed disclosures by default', () => {
    expect(formatString('ok')).toBe('ok')
    expect(formatString('true')).toBe('"true"')
    expect(formatString('0')).toBe('"0"')
    expect(formatString('null')).toBe('"null"')
    expect(formatString('')).toBe('""')

    const html = card({ payload: '{"result":"passed"}', log: 'loading\rready', flag: 'true' })
    expect(html).toContain('payload:')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('{ result }')
    expect(html).toContain('&quot;true&quot;')
    expect(html).toMatch(/aria-pressed="true">text</)
    expect(html).toMatch(/aria-pressed="false">escaped</)
    expect(html).toContain('>CR<')
    expect(html).toContain('aria-label="Copy string"')
  })

  it('offers opt-in markdown mode for multi-line markdown strings while defaulting to text', () => {
    const md = 'Review notes:\n- **bold** item with `code`'
    expect(looksLikeMarkdown(md)).toBe(true)
    expect(looksLikeMarkdown('single line **bold**')).toBe(false)
    expect(looksLikeMarkdown('plain\nmultiline\nlog')).toBe(false)

    const optIn = card({ notes: md })
    expect(optIn).toMatch(/aria-pressed="true">text</)
    expect(optIn).toMatch(/aria-pressed="false">markdown</)
    expect(optIn).toMatch(/aria-pressed="false">escaped</)
    expect(optIn).toContain('jv-str-box')
  })

  it('recognizes inline Markdown across CRLF lines and skips empty delimiter runs', () => {
    expect(looksLikeMarkdown('Notes:\r\n**bold**')).toBe(true)
    expect(looksLikeMarkdown('Notes:\n**** then **unfinished')).toBe(false)
    expect(looksLikeMarkdown('Notes:\n**** then **bold**')).toBe(true)
    expect(looksLikeMarkdown('Notes:\n``code`')).toBe(false)
    expect(looksLikeMarkdown('Notes:\n``code``')).toBe(true)
    expect(looksLikeMarkdown('Notes:\n***\n****\n**  **')).toBe(false)
    expect(looksLikeMarkdown('See [docs](https://example.com)\nline 2')).toBe(true)
    expect(looksLikeMarkdown('Notes:\n[docs](https://example.com')).toBe(false)
  })

  it('ignores long unpaired runs even when the line break is in the sample', () => {
    expect(looksLikeMarkdown(`\n${'['.repeat(50_000)}`)).toBe(false)
    expect(looksLikeMarkdown(`\n${'*'.repeat(50_000)}`)).toBe(false)
    expect(looksLikeMarkdown(`\n**bold** ${'*'.repeat(50_000)}`)).toBe(true)
  })
})

describe('collection previews', () => {
  it('distinguishes strings from primitives and keeps full tokens available in the inline preview', () => {
    const parts = inlineParts({ values: ['true', true, 0, null], sha: 'abcde123456789' })
    expect(parts?.map((part) => part.text).join('')).toBe('{ values: ["true", true, 0, null], sha: "abcde12…" }')
    expect(parts?.find((part) => part.text === '"abcde12…"')?.title).toBe('abcde123456789')
  })

  it('leaves complex strings, lossy values and oversized previews for individual rows', () => {
    for (const child of ['a\x1bb', 'a\u2028b', '{}', 'x'.repeat(81), undefined, -0, NaN, 1n, new Date()]) {
      expect(inlineParts({ child })).toBeNull()
    }
    expect(inlineParts([1, 2, 3, 4, 5, 6, 7])).toBeNull()
    expect(inlineParts([[[[1]]]])).toBeNull()
    expect(inlineParts(['one', 'two'], 10)).toBeNull()
  })

  it('shows JSON fields even when their names also exist on the object prototype', () => {
    const html = card({ constructor: 'one', toString: 'two' })
    expect(html).toContain('constructor:')
    expect(html).toContain('toString:')
  })

  it('keeps a footnote closed without reading fields and defers large subtrees until disclosure', () => {
    const data = { get items(): never { throw new Error('read a closed block') } }
    const footnote = card(data, true)
    expect(footnote).toContain('example.run')
    expect(footnote).toContain('items')
    expect(footnote).toContain('aria-expanded="false"')
    expect(footnote).not.toContain('Copy JSON')

    const items = Array.from({ length: 500 }, (_, i) => `item-${i}`)
    Object.defineProperty(items, 0, { get() { throw new Error('read a closed array') } })
    const html = card({ items })
    expect(html).toContain('[ 500 items ]')
    expect(html).toContain('aria-label="Copy JSON"')
    expect(html).not.toContain('item-499')

    // Top-level object pagination only reads values for the mounted page (first 50 fields).
    const wide: Record<string, unknown> = {}
    for (let i = 0; i < 60; i++) wide[`f${i}`] = i
    Object.defineProperty(wide, 'f55', {
      enumerable: true,
      get() { throw new Error('read beyond first page') },
    })
    const wideHtml = card(wide)
    expect(wideHtml).toContain('f0:')
    expect(wideHtml).toContain('Show more (10 left)')
  })
})

describe('copying JSON', () => {
  it('round-trips shared subtrees, including unabridged strings and original line endings', () => {
    const shared = { id: 'abcdef1234567890', log: 'a\r\nb\b\x1b', payload: ' [ 1 ] ' }
    const data = { a: shared, b: [shared, true, 0, null] }
    expect(JSON.parse(jsonCopyText(data)!)).toEqual(data)
  })

  it('refuses nested values, properties and array holes that JSON drops or changes', () => {
    const hidden = Object.defineProperty({}, 'secret', { value: 1 })
    const extra = Object.assign([1], { tag: true })
    for (const child of [undefined, Symbol(), () => 1, -0, NaN, Infinity, 2n, new Date(), new Map(), { [Symbol()]: 1 }, hidden, extra, Array(1)]) {
      expect(jsonCopyText({ child })).toBeNull()
    }
  })

  it('marks a cycle on the page and refuses cyclic or excessively deep copies without throwing', () => {
    const data: Record<string, unknown> = {}
    data.self = data
    expect(card(data)).toContain('Circular reference')
    expect(inlineParts(data)).toBeNull()
    expect(jsonCopyText(data)).toBeNull()
    let deep: object = {}
    for (let i = 0; i < 20_000; i++) deep = [deep]
    expect(jsonCopyText(deep)).toBeNull()
  })
})
