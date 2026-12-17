import { Braces, Check, ChevronDown, ChevronRight, Copy } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import type { BlockView, SchemaView } from '@vercel/board'
import * as board from './board.ts'
import { collectionPreview, collectionSummary, escapedString, formatString, hasEscapes, isCollapsibleToken, jsonCopyText, looksLikeMarkdown, readableStringParts, structuredString, tokenParts } from './json-value.ts'
import { Link } from './nav.tsx'
import { blockFieldMeta } from './store.ts'
import { nativeMenu } from './ui.tsx'

const MD_PLUGINS = [remarkGfm, remarkBreaks]
const MD_COMPONENTS = {
  a: ({ href, children }: { href?: string; children?: ReactNode }) => (
    <a href={href} target="_blank" rel="noreferrer">{children}</a>
  ),
}

/**
 * Page-shared ResizeObserver for intrinsic-width fitting across all open blocks.
 * Each registered slot is a flex-1 CSS box whose width CSS already computed; one rAF
 * batches all dirty reads before any writes across the whole page.
 */
type FitKind = 'collection' | 'token'
const fitKinds = new Map<HTMLElement, FitKind>()
const dirtySlots = new Set<HTMLElement>()
let fitObserver: ResizeObserver | null = null
let fitFrame = 0
let fontsWired = false

function flushFit() {
  fitFrame = 0
  const writes: Array<() => void> = []

  for (const slot of dirtySlots) {
    const kind = fitKinds.get(slot)
    if (!kind || !slot.isConnected) continue
    const available = slot.getBoundingClientRect().width
    if (available <= 0) continue

    if (kind === 'collection') {
      const cands = slot.querySelectorAll<HTMLElement>(':scope > .jv-cand')
      if (cands.length === 0) continue
      let chosen = cands[cands.length - 1]!
      for (const cand of cands) {
        if (cand.getBoundingClientRect().width <= available + 0.5) {
          chosen = cand
          break
        }
      }
      let needsWrite = !chosen.hasAttribute('data-selected')
      if (!needsWrite) {
        for (const cand of cands) {
          if (cand !== chosen && cand.hasAttribute('data-selected')) { needsWrite = true; break }
        }
      }
      if (needsWrite) {
        writes.push(() => {
          for (const cand of cands) {
            if (cand === chosen) cand.setAttribute('data-selected', '')
            else cand.removeAttribute('data-selected')
          }
        })
      }
    } else {
      const row = slot.closest<HTMLElement>('.jv-token-row')
      const prefix = slot.querySelector<HTMLElement>('.jv-token-prefix')
      if (!row || !prefix) continue
      const overflow = prefix.scrollWidth > prefix.clientWidth ? 'true' : 'false'
      if (row.dataset.overflow !== overflow) {
        writes.push(() => {
          const reveal = row.querySelector<HTMLElement>('.jv-token-reveal')
          if (overflow === 'false' && reveal && document.activeElement === reveal) {
            row.querySelector<HTMLElement>('.jv-copy')?.focus()
          }
          row.dataset.overflow = overflow
        })
      }
    }
  }

  dirtySlots.clear()
  for (const write of writes) write()
}

function scheduleFit(slot: HTMLElement) {
  dirtySlots.add(slot)
  if (fitFrame !== 0 || typeof requestAnimationFrame === 'undefined') return
  fitFrame = requestAnimationFrame(flushFit)
}

function getFitObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null
  if (!fitObserver) {
    fitObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (fitKinds.has(entry.target as HTMLElement)) scheduleFit(entry.target as HTMLElement)
      }
    })
  }
  if (!fontsWired && typeof document !== 'undefined' && document.fonts?.ready) {
    fontsWired = true
    void document.fonts.ready.then(() => {
      for (const slot of fitKinds.keys()) scheduleFit(slot)
    })
  }
  return fitObserver
}

function useFitSlot(kind: FitKind, active: boolean, dep: unknown) {
  const current = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (active && current.current) scheduleFit(current.current)
  }, [active, dep])
  return useCallback(
    (el: HTMLElement | null) => {
      const prev = current.current
      if (prev && prev !== el) {
        fitObserver?.unobserve(prev)
        fitKinds.delete(prev)
        dirtySlots.delete(prev)
      }
      current.current = active ? el : null
      if (active && el) {
        fitKinds.set(el, kind)
        getFitObserver()?.observe(el)
        scheduleFit(el)
      }
    },
    [kind, active],
  )
}

function CopyValue({ value, className = 'jv-act jv-copy' }: { value: string | object; className?: string }) {
  const baseLabel = typeof value === 'string' ? 'Copy string' : 'Copy JSON'
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const request = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    setState('idle')
    return () => {
      request.current++
      clearTimeout(timer.current)
    }
  }, [value])

  async function copy() {
    const id = ++request.current
    clearTimeout(timer.current)
    const text = typeof value === 'string' ? value : jsonCopyText(value)
    let next: 'copied' | 'failed' = 'failed'
    if (text !== null) {
      try {
        await navigator.clipboard.writeText(text)
        next = 'copied'
      } catch {
        // Clipboard access can be denied even when the API is present.
      }
    }
    if (request.current !== id) return
    setState(next)
    timer.current = setTimeout(() => setState('idle'), 1500)
  }

  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy unavailable' : baseLabel
  return (
    <button
      type="button"
      className={className}
      data-copied={state === 'copied' ? 'true' : undefined}
      onClick={copy}
      title={label}
      aria-label={label}
    >
      {state === 'copied' ? <Check size={12} strokeWidth={1.75} /> : <Copy size={12} strokeWidth={1.75} />}
    </button>
  )
}

/** Shared 3-track subgrid row: [gut] 16px [main] 1fr [act] 20px. */
function TreeRow({
  gutter,
  children,
  action,
  extra,
  className = '',
  overflow,
}: {
  gutter?: ReactNode
  children: ReactNode
  action?: ReactNode
  extra?: ReactNode
  className?: string
  overflow?: 'true' | 'false'
}) {
  return (
    <div className={className ? `jv-row ${className}` : 'jv-row'} data-overflow={overflow}>
      <span className="jv-gut">{gutter}</span>
      <div className="jv-main">{children}</div>
      {action}
      {extra}
    </div>
  )
}

type Row = { label: string; description?: string; ancestors: readonly object[] }
type Mode = 'json' | 'markdown' | 'text' | 'escaped'

function StringRow({ label, description, value, ancestors }: Row & { value: string }) {
  const parsed = useMemo(() => structuredString(value), [value])
  const parsedPreview = useMemo(() => (parsed ? collectionPreview(parsed) : null), [parsed])
  const markdown = useMemo(() => (!parsed && looksLikeMarkdown(value)), [parsed, value])
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState<Mode | undefined>()
  const modes: Mode[] = parsed
    ? ['json', 'text', 'escaped']
    : markdown
      ? ['text', 'markdown', 'escaped']
      : hasEscapes(value)
        ? ['text', 'escaped']
        : []
  const mode = choice && modes.includes(choice) ? choice : modes[0] ?? 'text'
  const key = <span className="jv-key" title={description || label}>{label}:</span>
  const url = /^https?:\/\/\S+$/.test(value)
  const token = !modes.length && isCollapsibleToken(value)
  const tokenSlotRef = useFitSlot('token', token && !open, value)

  const controls = modes.length > 0 && (
    <span className="jv-modes" role="group" aria-label="String display">
      {modes.map((name) => (
        <button type="button" key={name} aria-pressed={mode === name} onClick={() => setChoice(name)}>{name}</button>
      ))}
    </span>
  )

  if (parsed) {
    return (
      <div className="jv-row">
        <div className="jv-disclosure">
          <button type="button" className="jv-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span className="jv-gut">
              {open ? <ChevronDown size={12} strokeWidth={1.75} /> : <ChevronRight size={12} strokeWidth={1.75} />}
            </span>
            <span className="jv-main">
              {key}
              {!open && <span className="jv-one jv-string">&quot;{parsedPreview}&quot;</span>}
            </span>
          </button>
          {open && controls}
        </div>
        <CopyValue value={value} />
        {open && (
          mode === 'json'
            ? <Children value={parsed} ancestors={ancestors} />
            : <div className="jv-wide jv-str-box"><StringText value={value} escaped={mode === 'escaped'} /></div>
        )}
      </div>
    )
  }

  // Unbroken long token: middle-truncated with short fixed tail; expands in place on the same line
  // with a stationary ↗ / ↙ toggle at the right edge so pointer and keyboard focus never jump.
  if (token) {
    const parts = !open ? tokenParts(value) : null
    const tokenContent = parts && (
      <>
        <span className="jv-token-prefix">{parts.prefix}</span>
        <span className="jv-token-suffix">{parts.suffix}</span>
      </>
    )
    return (
      <TreeRow
        className={open ? 'jv-token-open' : 'jv-token-row'}
        overflow={open ? undefined : 'true'}
        action={<CopyValue value={value} />}
      >
        {key}
        {!open ? (
          <span ref={tokenSlotRef} className="jv-fit jv-token" title={value}>
            {url ? (
              <a href={value} target="_blank" rel="noreferrer" className="jv-token-link">{tokenContent}</a>
            ) : tokenContent}
          </span>
        ) : (
          <span className="jv-token-full">
            {url ? <a href={value} target="_blank" rel="noreferrer">{value}</a> : value}
          </span>
        )}
        <button
          type="button"
          className="jv-token-reveal"
          aria-expanded={open}
          aria-label={open ? 'Collapse string' : 'Show full string'}
          title={open ? 'Collapse string' : 'Show full string'}
          onClick={() => setOpen(!open)}
        >
          {open ? '↙' : '↗'}
        </button>
      </TreeRow>
    )
  }

  // Short plain string
  if (!modes.length && value.length <= 80) {
    return (
      <TreeRow action={<CopyValue value={value} />}>
        <span className="jv-inline-row">
          {key}{' '}
          {url ? (
            <a href={value} target="_blank" rel="noreferrer">{value}</a>
          ) : (
            <span className="jv-string">{formatString(value)}</span>
          )}
        </span>
      </TreeRow>
    )
  }

  // Long, Markdown, or escaped/control-character string
  return (
    <TreeRow
      action={<CopyValue value={value} />}
      extra={
        <div className="jv-wide jv-str-box">
          {mode === 'markdown' ? <MarkdownString value={value} /> : <StringText value={value} escaped={mode === 'escaped'} />}
        </div>
      }
    >
      {key}
      {controls}
    </TreeRow>
  )
}

function MarkdownString({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const markdown = useMemo(() => (
    <Markdown remarkPlugins={MD_PLUGINS} components={MD_COMPONENTS} skipHtml>{value}</Markdown>
  ), [value])

  useEffect(() => {
    if (expanded) return
    // Observe the full content: the preview stays seven lines tall even as the text reflows.
    const el = content.current!
    const preview = el.parentElement!
    const observer = new ResizeObserver(() => setClipped(el.offsetHeight > preview.clientHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded])

  return (
    <>
      <div
        className={expanded ? undefined : 'jv-md-preview'}
        data-clipped={clipped && !expanded ? '' : undefined}
        onFocus={(event) => {
          if (clipped && !expanded && event.target.getBoundingClientRect().bottom > event.currentTarget.getBoundingClientRect().bottom) {
            setExpanded(true)
          }
        }}
      >
        <div ref={content} className="jv-md text">{markdown}</div>
      </div>
      {clipped && (
        <button type="button" className="jv-more faint" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : `Show all (${value.length} chars)`}
        </button>
      )}
    </>
  )
}

function StringText({ value, escaped }: { value: string; escaped: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const text = escaped ? escapedString(value) : value
  const breaks = /\r?\n|[\u2028\u2029]/
  const clamp = text.length > 360 || text.split(breaks, 6).length > 5
  const display = clamp && !expanded ? text.slice(0, 320).split(breaks, 5).join('\n') + '…' : text
  return (
    <>
      <div className="jv-text">
        {escaped ? display : readableStringParts(display).map((part, i) => part.kind === 'text' ? part.text : (
          <span key={i} className="jv-control" title={`Control character ${escapedString(part.original)}`}>{part.text}</span>
        ))}
      </div>
      {clamp && (
        <button type="button" className="jv-more faint" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : `Show all (${value.length} chars)`}
        </button>
      )}
    </>
  )
}

function CollectionRow({ label, description, value, ancestors }: Row & { value: object }) {
  const [open, setOpen] = useState(false)
  const summary = useMemo(() => (open ? null : collectionSummary(value, 180)), [open, value])
  const hasMultiple = Boolean(summary && (summary.inline || summary.keys))
  const slotRef = useFitSlot('collection', !open && hasMultiple, summary)

  return (
    <div className="jv-row">
      <button type="button" className="jv-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="jv-gut">
          {open ? <ChevronDown size={12} strokeWidth={1.75} /> : <ChevronRight size={12} strokeWidth={1.75} />}
        </span>
        <span className="jv-main">
          <span className="jv-key" title={description || label}>{label}:</span>
          {!open && summary && (
            hasMultiple ? (
              <span ref={slotRef} className="jv-fit jv-fit-cands">
                {summary.inline && (
                  <span className="jv-cand jv-inline">
                    {summary.inline.map((part, i) => <span key={i} className={`jv-${part.kind}`} title={part.title}>{part.text}</span>)}
                  </span>
                )}
                {summary.keys && (
                  <span className="jv-cand jv-preview" data-selected="">{summary.keys}</span>
                )}
                <span className="jv-cand jv-preview faint" data-selected={summary.keys ? undefined : ''}>{summary.count}</span>
              </span>
            ) : (
              <span className="jv-preview faint">{summary.count}</span>
            )
          )}
        </span>
      </button>
      <CopyValue value={value} />
      {open && <Children value={value} ancestors={ancestors} />}
    </div>
  )
}

const PAGE_SIZE = 50

/** Read children only when disclosed, and mount one page at a time even for a wide object or array. */
function Children({ value, ancestors, fields }: { value: object; ancestors: readonly object[]; fields?: ReturnType<typeof blockFieldMeta> }) {
  const [limit, setLimit] = useState(PAGE_SIZE)
  const keys = useMemo(() => (fields || Array.isArray(value) ? [] : Object.keys(value)), [fields, value])
  const count = fields?.length ?? (Array.isArray(value) ? value.length : keys.length)
  const path = [...ancestors, value]
  const rows = []
  for (let i = 0; i < Math.min(limit, count); i++) {
    const field = fields?.[i]
    const name = field?.name ?? keys?.[i] ?? String(i)
    const label = Array.isArray(value) ? `[${i}]` : name
    const child = (value as Record<string, unknown>)[name]
    rows.push(<PropertyRow key={name} label={label} description={field?.description} value={child} ancestors={path} />)
  }
  return (
    <div className={fields ? 'jv jv-root' : 'jv jv-kids'} {...nativeMenu}>
      {count ? rows : <div className="jv-row"><span className="jv-gut" /><span className="jv-main faint">{fields ? 'No fields' : Array.isArray(value) ? '[]' : '{}'}</span></div>}
      {count > limit && (
        <div className="jv-row">
          <span className="jv-gut" />
          <div className="jv-main">
            <button type="button" className="jv-more faint" onClick={() => setLimit(limit + PAGE_SIZE)}>Show more ({count - limit} left)</button>
          </div>
        </div>
      )}
    </div>
  )
}

function PropertyRow({ value, ...row }: Row & { value: unknown }) {
  const { ancestors, label, description } = row
  let text: string
  if (value !== null && typeof value === 'object' && ancestors.includes(value)) text = 'Circular reference'
  else if (ancestors.length > 32) text = 'Depth limit reached'
  else if (value !== null && typeof value === 'object') return <CollectionRow {...row} value={value} />
  else if (typeof value === 'string') return <StringRow {...row} value={value} />
  else if (Object.is(value, -0)) text = '-0'
  else if (typeof value === 'bigint') text = `${value}n`
  else text = String(value)
  const kind = typeof value === 'boolean' || typeof value === 'number' ? typeof value : 'null'
  return (
    <TreeRow>
      <span className="jv-inline-row">
        <span className="jv-key" title={description || label}>{label}:</span>{' '}
        <span className={`jv-${kind}`}>{text}</span>
      </span>
    </TreeRow>
  )
}

function rawJsonText(value: unknown): string {
  const exact = jsonCopyText(value)
  if (exact !== null) return exact
  try {
    return JSON.stringify(value, null, 2) ?? 'JSON view unavailable'
  } catch {
    return 'JSON view unavailable'
  }
}

/**
 * One block. `schema` is its registered version: undefined when the registry doesn't hold it (the
 * page shows the data as it is), and `registry` says whether the registry has been read at all.
 * `collapsedByDefault` keeps blocks as quiet one-line footnotes when a message already carries prose.
 */
export function BlockCard({
  block,
  schema,
  registry,
  collapsedByDefault = true,
}: {
  block: BlockView
  schema: SchemaView | undefined
  registry: boolean
  collapsedByDefault?: boolean
}) {
  const [open, setOpen] = useState(!collapsedByDefault)
  const [raw, setRaw] = useState(false)
  const id = `${block.schema}@${block.version}`
  useEffect(() => {
    if (registry && !schema) void board.findSchema(id)
  }, [registry, schema === undefined, id])

  // Priority-fitted footnote candidates: keys preview -> count -> empty (schema name never truncates for preview).
  const footnote = useMemo(() => {
    if (open) return null
    const keys = Object.keys(block.data)
    const preview = collectionPreview(block.data)
    const count = keys.length === 0 ? '{}' : keys.length === 1 ? '{ 1 field }' : `{ ${keys.length} fields }`
    return { keys: preview !== count ? preview : null, count }
  }, [open, block.data])
  const footnoteRef = useFitSlot('collection', !open && Boolean(footnote), footnote)
  const unknown = registry && !schema

  return (
    <div className={open ? 'block' : 'block block-closed'} data-open={open ? '' : undefined}>
      <div className="jv">
        <div className="jv-row">
          <button
            type="button"
            className="jv-toggle block-head-toggle"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            title={open ? 'Collapse block' : 'Expand block'}
          >
            <span className="jv-gut">
              {open ? <ChevronDown size={12} strokeWidth={1.75} /> : <ChevronRight size={12} strokeWidth={1.75} />}
            </span>
            <span className="jv-main block-title">
              <span className="block-schema" title={id}>
                {block.schema}
                <span className="block-ver">@{block.version}</span>
              </span>
              {!open && footnote && (
                <span ref={footnoteRef} className="jv-fit jv-fit-cands block-sum">
                  {footnote.keys && <span className="jv-cand jv-preview" data-selected="">{footnote.keys}</span>}
                  <span className="jv-cand jv-preview faint" data-selected={footnote.keys ? undefined : ''}>{footnote.count}</span>
                  <span className="jv-cand" aria-hidden="true" />
                </span>
              )}
            </span>
          </button>
          {open && (
            <div className="block-tools">
              {unknown ? (
                <span className="block-schema-link faint">unknown schema</span>
              ) : (
                <Link to={`/settings/schemas/${encodeURIComponent(id)}`} className="block-schema-link faint" title={schema?.description ?? id}>
                  schema
                </Link>
              )}
              <button
                type="button"
                className={`block-tool${raw ? ' on' : ''}`}
                title={raw ? 'Structured view' : 'Raw JSON'}
                aria-pressed={raw}
                onClick={() => setRaw(!raw)}
              >
                <Braces size={12} strokeWidth={1.75} />
              </button>
              <CopyValue value={block.data} className="block-tool jv-copy" />
            </div>
          )}
        </div>
        {open && (
          raw ? (
            <pre className="block-raw" {...nativeMenu}>{rawJsonText(block.data)}</pre>
          ) : (
            <Children value={block.data} ancestors={[]} fields={blockFieldMeta(block, schema)} />
          )
        )}
      </div>
    </div>
  )
}
