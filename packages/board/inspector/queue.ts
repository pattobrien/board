import { useEffect, useReducer } from 'react'
import type { TaskFilter } from './store.ts'

/** The time now, read again the moment a lease ends, so a claim that lapses shows as over without a reload. */
export function useLapse(until: string | undefined): number {
  const [, again] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (until === undefined) return
    const left = Date.parse(until) - Date.now()
    if (left <= 0) return
    // A timer takes at most 2^31 ms; no lease is that long.
    const timer = setTimeout(again, Math.min(left + 50, 2 ** 31 - 1))
    return () => clearTimeout(timer)
  }, [until])
  return Date.now()
}

/** A profile's actor under a principal, as the board writes one: the profile in lowercase. */
export const actorFor = (principal: string, profile: string) => `${principal}+${profile.trim().toLowerCase()}`

/** `#17 19, 21` as task IDs. */
export const taskIds = (text: string): string[] => [...new Set(text.split(/[\s,]+/).map((id) => id.replace(/^#/, '')).filter(Boolean))]

export const HOLD_KINDS = ['needs_input', 'awaiting_approval']

export const STATES = ['open', 'waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled', 'all'] as const

/** The view's filter, from its URL: `/tasks?state=ready&channel=work/&label=step=fix`. */
export function readFilter(params: URLSearchParams): TaskFilter {
  const state = params.get('state') ?? 'open'
  const one = (name: 'channel' | 'owner' | 'for') => (params.get(name) ? { [name]: params.get(name)! } : {})
  return {
    state: (STATES as readonly string[]).includes(state) ? (state as TaskFilter['state']) : 'open',
    label: params.getAll('label').filter(Boolean),
    ...one('channel'),
    ...one('owner'),
    ...one('for'),
  }
}
