import { describe, expect, it } from 'vitest'
import type { MessageView } from '@vercel/board'
import { NO_PROJECTORS, resolveSectionDisclosure, runThreadProjectors, sectionHasMessage, syncFrozenProjection, unreadReplyIds, type ThreadProjector, type ThreadSection } from '../inspector/structured.ts'

function msg(id: string, overrides: Partial<MessageView> = {}): MessageView {
  return {
    id,
    channel: 'acme/web',
    text: '',
    re: id === '1' ? null : '1',
    replyTo: null,
    thread: 't1',
    labels: {},
    reactions: {},
    by: { actor: 'local:user:ada', principal: 'local:user:ada', profile: null },
    noSync: false,
    origin: null,
    from: null,
    createdAt: '2026-12-11T22:00:00Z',
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: [],
    links: [],
    task: null,
    version: 1,
    revision: 1,
    author: { kind: 'person', handle: 'ada', name: 'Ada', avatar: null },
    blocks: [],
    ...overrides,
  } as MessageView
}

describe('opt-in thread projectors', () => {
  it('returns null when no projectors are registered and skips throwing projectors', () => {
    const root = msg('1', { text: 'Root' })
    const replies = [msg('2', { text: 'Reply' })]
    expect(runThreadProjectors({ root, replies, schemas: null }, NO_PROJECTORS)).toBeNull()

    const boom: ThreadProjector = () => {
      throw new Error('boom')
    }
    const valid: ThreadProjector = () => ({
      sections: [{ id: 's1', label: 's1', summary: '', visible: replies, notes: [], status: null }],
      ungrouped: [],
    })
    expect(runThreadProjectors({ root, replies, schemas: null }, [boom, valid])?.sections[0]?.id).toBe('s1')
  })

  it('requires an exact permutation of replies and unique section IDs', () => {
    const root = msg('1', { text: 'Root' })
    const m2 = msg('2', { text: 'A' })
    const m3 = msg('3', { text: 'B' })
    const replies = [m2, m3]

    // Drops a reply
    const lossy: ThreadProjector = () => ({
      sections: [{ id: 's1', label: 's1', summary: '', visible: [m2], notes: [], status: null }],
      ungrouped: [],
    })
    expect(runThreadProjectors({ root, replies, schemas: null }, [lossy])).toBeNull()

    // Duplicates a reply
    const dup: ThreadProjector = () => ({
      sections: [{ id: 's1', label: 's1', summary: '', visible: [m2, m3, m3], notes: [], status: null }],
      ungrouped: [],
    })
    expect(runThreadProjectors({ root, replies, schemas: null }, [dup])).toBeNull()

    // Fabricates a reply not in input.replies
    const fabricated: ThreadProjector = () => ({
      sections: [{ id: 's1', label: 's1', summary: '', visible: [m2, msg('999')], notes: [], status: null }],
      ungrouped: [],
    })
    expect(runThreadProjectors({ root, replies, schemas: null }, [fabricated])).toBeNull()

    // Duplicate section IDs
    const dupSection: ThreadProjector = () => ({
      sections: [
        { id: 'same', label: 'one', summary: '', visible: [m2], notes: [], status: null },
        { id: 'same', label: 'two', summary: '', visible: [m3], notes: [], status: null },
      ],
      ungrouped: [],
    })
    expect(runThreadProjectors({ root, replies, schemas: null }, [dupSection])).toBeNull()
  })

  it('validates both sides of the newFrom unread boundary', () => {
    const root = msg('1', { text: 'Root' })
    const m2 = msg('2', { text: 'read' })
    const m3 = msg('3', { text: 'first unread' })
    const m4 = msg('4', { text: 'second unread' })
    const replies = [m2, m3, m4]

    // Moves unread m4 before newFrom (m3) -> rejected
    const unreadAbove: ThreadProjector = () => ({
      sections: [
        { id: 'A', label: 'A', summary: '', visible: [m2, m4], notes: [], status: null },
        { id: 'B', label: 'B', summary: '', visible: [m3], notes: [], status: null },
      ],
      ungrouped: [],
    })
    expect(runThreadProjectors({ root, replies, schemas: null }, [unreadAbove], '3')).toBeNull()

    // Moves read m2 after newFrom (m3) -> rejected
    const readBelow: ThreadProjector = () => ({
      sections: [
        { id: 'A', label: 'A', summary: '', visible: [m3], notes: [], status: null },
        { id: 'B', label: 'B', summary: '', visible: [m2, m4], notes: [], status: null },
      ],
      ungrouped: [],
    })
    expect(runThreadProjectors({ root, replies, schemas: null }, [readBelow], '3')).toBeNull()

    // Preserves both sides -> accepted, and hydrates canonical MessageView objects
    const staleCopy = { ...m2, text: 'stale copy from memoized projector' }
    const clean: ThreadProjector = () => ({
      sections: [
        { id: 'A', label: 'A', summary: '', visible: [staleCopy], notes: [], status: null },
        { id: 'B', label: 'B', summary: '', visible: [m3, m4], notes: [], status: null },
      ],
      ungrouped: [],
    })
    const accepted = runThreadProjectors({ root, replies, schemas: null }, [clean], '3')
    expect(accepted).not.toBeNull()
    expect(accepted!.sections[0]!.visible[0]).toBe(m2)

    // Syncing a frozen projection during an inline edit refreshes live replies and exposes newly arrived trailing replies
    const m2Edited = { ...m2, text: 'live edited text' }
    const m5New = msg('5', { text: 'arrived during edit' })
    const synced = syncFrozenProjection(accepted!, [m2Edited, m3, m4, m5New])
    expect(synced.projection.sections[0]!.visible[0]).toBe(m2Edited)
    expect(synced.trailing).toEqual([m5New])
  })

  it('preserves open sections across live updates and locks open sections with unread replies, deep-links, or active edits', () => {
    const m2 = msg('2', { text: 'Visible' })
    const m3 = msg('3', { text: 'Secondary note', noSync: true })
    const m4 = msg('4', { text: 'Later unread' })
    const section: ThreadSection = {
      id: 'round-1',
      label: 'round 1',
      summary: 'Visible',
      visible: [m2],
      notes: [m3],
      status: null,
    }
    expect(sectionHasMessage(section, '3')).toEqual({ inSection: true, inNotes: true })

    // Previously opened section stays open when a new section arrives
    expect(
      resolveSectionDisclosure({
        section,
        index: 0,
        total: 2,
        explicitOpen: undefined,
        explicitNotesOpen: undefined,
        everOpened: true,
        unreadIds: new Set(),
        targetId: null,
        editingId: null,
      }),
    ).toEqual({ open: true, lockedOpen: false, notesOpen: false, lockedNotesOpen: false })

    // Unread message inside folded notes locks both section and notes open
    const unread = unreadReplyIds([m2, m3, m4], '3')
    expect(
      resolveSectionDisclosure({
        section,
        index: 0,
        total: 3,
        explicitOpen: false,
        explicitNotesOpen: false,
        everOpened: false,
        unreadIds: unread,
        targetId: null,
        editingId: null,
      }),
    ).toEqual({ open: true, lockedOpen: true, notesOpen: true, lockedNotesOpen: true })

    // Active editor locks section open
    expect(
      resolveSectionDisclosure({
        section,
        index: 0,
        total: 2,
        explicitOpen: false,
        explicitNotesOpen: undefined,
        everOpened: false,
        unreadIds: new Set(),
        targetId: null,
        editingId: '2',
      }),
    ).toEqual({ open: true, lockedOpen: true, notesOpen: false, lockedNotesOpen: false })

    // Single section stays locked open
    expect(
      resolveSectionDisclosure({
        section,
        index: 0,
        total: 1,
        explicitOpen: false,
        explicitNotesOpen: undefined,
        everOpened: false,
        unreadIds: new Set(),
        targetId: null,
        editingId: null,
      }),
    ).toEqual({ open: true, lockedOpen: true, notesOpen: false, lockedNotesOpen: false })
  })
})
