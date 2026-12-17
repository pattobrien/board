import type { MessageView, SchemaView } from '@vercel/board'

/**
 * Data-first thread projection contract for the Board inspector.
 *
 * A projector is a pure function `(input) => ThreadViewModel | null` passed by
 * an embedding app via `<App projectors={[...]} />`. The inspector owns all
 * layout and styling, keeps the raw flat log one click away, and never guesses
 * application-specific semantics by default.
 */
export type ProjectionTone = 'ok' | 'warn' | 'bad' | 'plain'

export type ProjectedFact = {
  /** Short key shown in the `.thread-facts` definition list (e.g. "Checks"). */
  label: string
  /** Concise value string. */
  value: string
  tone?: ProjectionTone
}

export type ProjectedDiagnostic = {
  /** Message ID where the anomaly was observed. */
  messageId: string
  /** Short human-readable diagnostic. */
  detail: string
  tone?: 'warn' | 'bad'
}

export type ThreadSection = {
  /** Stable unique identifier for folding/state (e.g. "commit:e4f5a6b"). */
  id: string
  /** Concise human-readable section heading (e.g. "commit e4f5a6b", "round 1"). */
  label: string
  /** Optional abbreviated identifier shown faint beside an ordinal label. */
  token?: string
  /** Short summary shown when the section is collapsed. */
  summary: string
  /** Primary visible replies in this section. */
  visible: MessageView[]
  /** Optional secondary replies folded behind a quiet toggle. */
  notes: MessageView[]
  /** Optional inline status supplied by the projector. */
  status: { label: string; tone: ProjectionTone } | null
}

export type ThreadViewModel = {
  /** Optional header facts rendered in `.thread-facts` directly under `<Header>` / `TaskCard`. */
  facts?: readonly ProjectedFact[]
  /** Optional diagnostics surfaced quietly in `.thread-facts`. */
  diagnostics?: readonly ProjectedDiagnostic[]
  /** Ordered reply sections (oldest first, matching the log). */
  sections: ThreadSection[]
  /** Replies before any section started. */
  ungrouped: MessageView[]
}

export type ThreadProjectorInput = {
  root: MessageView
  replies: readonly MessageView[]
  schemas: readonly SchemaView[] | null
}

/** A pure thread projector; return `null` to decline and let the next projector handle the thread. */
export type ThreadProjector = (input: ThreadProjectorInput) => ThreadViewModel | null

export const NO_PROJECTORS: readonly ThreadProjector[] = Object.freeze([])

/**
 * Run opt-in projectors in order, returning the first valid non-null projection.
 *
 * Safety invariants enforced before accepting a projection:
 * 1. Throwing projectors are skipped so a buggy extension never crashes the thread pane.
 * 2. Every `section.id` must be unique.
 * 3. Projected replies must be an exact bijection (permutation) of `input.replies` — no drops, duplicates, or fabricated IDs.
 * 4. If `newFrom` is set, read replies must stay before `newFrom` and unread replies must stay at/after `newFrom` (both sides of the boundary).
 */
export function runThreadProjectors(
  input: ThreadProjectorInput,
  projectors: readonly ThreadProjector[] = NO_PROJECTORS,
  newFrom: string | null = null,
): ThreadViewModel | null {
  if (projectors.length === 0) return null
  for (const project of projectors) {
    let result: ThreadViewModel | null
    try {
      result = project(input)
    } catch {
      continue
    }
    if (!result) continue
    if (!hasUniqueSectionIds(result)) continue
    const rendered = projectedMessageIds(result)
    const canonical = new Map(input.replies.map((r) => [r.id, r]))
    if (!isExactReplyPermutation(canonical, rendered)) continue
    if (newFrom !== null && !preservesUnreadBoundary(input.replies, rendered, newFrom)) continue
    return hydrateProjection(result, canonical)
  }
  return null
}

/**
 * Re-hydrate a frozen projection against live `replies` while an inline edit is active:
 * - Every already-placed message ID resolves to its latest canonical `MessageView`
 *   (so live edits and reactions on other messages stay fresh without moving the editor).
 * - Any newly arrived replies not yet in the frozen layout are returned in `trailing`
 *   so they render immediately after the sections instead of being hidden until edit ends.
 */
export function syncFrozenProjection(
  frozen: ThreadViewModel,
  replies: readonly MessageView[],
): { projection: ThreadViewModel; trailing: MessageView[] } {
  const canonical = new Map(replies.map((r) => [r.id, r]))
  const placed = new Set<string>()
  const pick = (list: readonly MessageView[]): MessageView[] => {
    const next: MessageView[] = []
    for (const m of list) {
      const live = canonical.get(m.id)
      if (!live) continue
      placed.add(live.id)
      next.push(live)
    }
    return next
  }
  const projection: ThreadViewModel = {
    ...frozen,
    ungrouped: pick(frozen.ungrouped),
    sections: frozen.sections.map((section) => ({
      ...section,
      visible: pick(section.visible),
      notes: pick(section.notes),
    })),
  }
  const trailing = replies.filter((r) => !placed.has(r.id))
  return { projection, trailing }
}

function hydrateProjection(vm: ThreadViewModel, canonical: ReadonlyMap<string, MessageView>): ThreadViewModel {
  const resolve = (list: readonly MessageView[]): MessageView[] => list.map((m) => canonical.get(m.id)!)
  return {
    ...vm,
    ungrouped: resolve(vm.ungrouped),
    sections: vm.sections.map((section) => ({
      ...section,
      visible: resolve(section.visible),
      notes: resolve(section.notes),
    })),
  }
}

function hasUniqueSectionIds(vm: ThreadViewModel): boolean {
  const seen = new Set<string>()
  for (const section of vm.sections) {
    if (!section.id || seen.has(section.id)) return false
    seen.add(section.id)
  }
  return true
}

function projectedMessageIds(vm: ThreadViewModel): string[] {
  const ids: string[] = []
  for (const m of vm.ungrouped) ids.push(m.id)
  for (const section of vm.sections) {
    for (const m of section.visible) ids.push(m.id)
    for (const m of section.notes) ids.push(m.id)
  }
  return ids
}

/** Require an exact 1:1 permutation of `input.replies` (no drops, no duplicates, no fabricated IDs). */
function isExactReplyPermutation(canonical: ReadonlyMap<string, MessageView>, rendered: readonly string[]): boolean {
  if (rendered.length !== canonical.size) return false
  const seen = new Set<string>()
  for (const id of rendered) {
    if (!canonical.has(id) || seen.has(id)) return false
    seen.add(id)
  }
  return seen.size === canonical.size
}

/**
 * Validate both sides of the `newFrom` unread boundary:
 * - No unread reply may appear before `newFrom` in rendered order.
 * - No already-read reply may appear after `newFrom` in rendered order.
 */
function preservesUnreadBoundary(replies: readonly MessageView[], rendered: readonly string[], newFrom: string): boolean {
  const unreadStart = replies.findIndex((r) => r.id === newFrom)
  if (unreadStart === -1) return true
  const readIds = new Set(replies.slice(0, unreadStart).map((r) => r.id))
  const unreadIds = new Set(replies.slice(unreadStart).map((r) => r.id))
  const renderedNewIdx = rendered.indexOf(newFrom)
  if (renderedNewIdx === -1) return false
  for (let i = 0; i < renderedNewIdx; i += 1) {
    if (unreadIds.has(rendered[i]!)) return false
  }
  for (let i = renderedNewIdx + 1; i < rendered.length; i += 1) {
    if (readIds.has(rendered[i]!)) return false
  }
  return true
}

/** Return the set of unread reply IDs starting at `newFrom` (empty when `newFrom` is absent). */
export function unreadReplyIds(replies: readonly MessageView[], newFrom: string | null): ReadonlySet<string> {
  if (!newFrom) return new Set()
  const idx = replies.findIndex((r) => r.id === newFrom)
  if (idx === -1) return new Set()
  return new Set(replies.slice(idx).map((r) => r.id))
}

/** True when a section contains any message ID in `ids` (either in `visible` or in `notes`). */
export function sectionHasAny(section: ThreadSection, ids: ReadonlySet<string>): { inSection: boolean; inNotes: boolean } {
  if (ids.size === 0) return { inSection: false, inNotes: false }
  const inNotes = section.notes.some((m) => ids.has(m.id))
  const inVisible = section.visible.some((m) => ids.has(m.id))
  return { inSection: inVisible || inNotes, inNotes }
}

/** True when a section contains `messageId` (either in `visible` or in `notes`). */
export function sectionHasMessage(section: ThreadSection, messageId: string | null | undefined): { inSection: boolean; inNotes: boolean } {
  if (!messageId) return { inSection: false, inNotes: false }
  if (section.visible.some((m) => m.id === messageId)) return { inSection: true, inNotes: false }
  if (section.notes.some((m) => m.id === messageId)) return { inSection: true, inNotes: true }
  return { inSection: false, inNotes: false }
}

export type DisclosureInput = {
  section: ThreadSection
  index: number
  total: number
  explicitOpen: boolean | undefined
  explicitNotesOpen: boolean | undefined
  everOpened: boolean
  unreadIds: ReadonlySet<string>
  targetId: string | null
  editingId: string | null
}

/**
 * Pure disclosure decision for a section and its folded notes:
 * - A single section is always open (and non-collapsible).
 * - Active editing (`editingId`), an explicit deep-link (`targetId`), or any unread
 *   reply (`unreadIds`) locks the containing section (and notes) open so no unread
 *   message, target, or active edit is ever hidden.
 * - Any section already opened once stays open when a newer section arrives.
 */
export function resolveSectionDisclosure(input: DisclosureInput): {
  open: boolean
  lockedOpen: boolean
  notesOpen: boolean
  lockedNotesOpen: boolean
} {
  const singleSection = input.total === 1
  const unreadHit = sectionHasAny(input.section, input.unreadIds)
  const targetHit = sectionHasMessage(input.section, input.targetId)
  const editHit = sectionHasMessage(input.section, input.editingId)

  const lockedOpen = singleSection || unreadHit.inSection || targetHit.inSection || editHit.inSection
  const lockedNotesOpen = unreadHit.inNotes || targetHit.inNotes || editHit.inNotes

  const open = lockedOpen ? true : (input.explicitOpen ?? (input.everOpened || input.index === input.total - 1))
  const notesOpen = lockedNotesOpen ? true : (input.explicitNotesOpen ?? false)
  return { open, lockedOpen, notesOpen, lockedNotesOpen }
}
