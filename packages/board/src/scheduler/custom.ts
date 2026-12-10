import { vercelQueues, type QueueTransport } from 'experimental-a2/scheduler-vercel'
import { z } from 'zod'
import { boardScheduler, type Scheduler } from './board.ts'

/** One event a scheduled append writes. */
export const ScheduledEvent = z.object({
  id: z.string(),
  type: z.string(),
  payload: z.unknown(),
})
export type ScheduledEvent = z.infer<typeof ScheduledEvent>

/** A wake-up: the board runs what's pending in a session. */
export const DrainTask = z.object({
  version: z.literal(1),
  kind: z.literal('drain'),
  key: z.string().min(1),
  dueAt: z.number().int().multipleOf(1000),
  contract: z.string().min(1),
  sessionId: z.string().min(1),
})
export type DrainTask = z.infer<typeof DrainTask>

/** A timer: scheduled messages, leases running out, and retries are events written when it's due. */
export const AppendTask = z.object({
  version: z.literal(1),
  kind: z.literal('append'),
  key: z.string().min(1),
  dueAt: z.number().int().multipleOf(1000),
  id: z.string().min(1),
  contract: z.string().min(1),
  sessionId: z.string().min(1),
  events: z.array(ScheduledEvent).min(1),
  originIndex: z.number().int().positive().optional(),
})
export type AppendTask = z.infer<typeof AppendTask>

/** A session cleared when it's due, if nothing was written to it since. */
export const ClearTask = z.object({
  version: z.literal(1),
  kind: z.literal('clear'),
  key: z.string().min(1),
  dueAt: z.number().int().multipleOf(1000),
  id: z.string().min(1),
  contract: z.string().min(1),
  sessionId: z.string().min(1),
  ifLastIndex: z.number().int().nonnegative(),
})
export type ClearTask = z.infer<typeof ClearTask>

/**
 * What a board asks its scheduler to keep: due at `dueAt`, in epoch milliseconds. A task is its
 * `key`: one asked for again under a key you hold is the same task.
 */
export const ScheduledTask = z.discriminatedUnion('kind', [DrainTask, AppendTask, ClearTask])
export type ScheduledTask = z.infer<typeof ScheduledTask>

/** What came of a delivery: drop a task that's delivered, and deliver one to retry again at `at`. */
export type Delivery = { outcome: 'delivered' } | { outcome: 'retry'; at: number; reason: string }

export type CustomSchedulerOptions = {
  /** Keeps `task` until it's due, then hands it to the scheduler's `deliver`. */
  schedule(task: ScheduledTask): Promise<void>
}

/** A scheduler written outside the package: pass it to `postgres({ scheduler })`. */
export type CustomScheduler = Scheduler & {
  /** Delivers a due task to the board this scheduler serves, and says what to do with it next. */
  deliver(task: ScheduledTask): Promise<Delivery>
}

const RETRY_MS = 30_000

const retry = (error: unknown): Delivery => ({
  outcome: 'retry',
  at: Math.ceil((Date.now() + RETRY_MS) / 1000) * 1000,
  reason: error instanceof Error ? error.message : String(error),
})

type Handed = { task: ScheduledTask; delivery?: Delivery }

/**
 * A scheduler that keeps its tasks wherever `schedule` puts them, and hands each back to `deliver`
 * once it's due. Board decides what a delivery runs, and when to deliver again.
 */
export function customScheduler(options: CustomSchedulerOptions): CustomScheduler {
  const handed = new WeakMap<Request, Handed>()
  const transport: QueueTransport = {
    async send(_topic, message, sent) {
      await options.schedule(ScheduledTask.parse({ ...message, key: sent?.idempotencyKey }))
    },
    handleCallback: (handler) => async (request) => {
      const held = handed.get(request)
      if (!held)
        return Response.json({ error: { code: 'not_found', message: 'this scheduler takes its tasks from deliver(), not over HTTP' } }, { status: 404 })
      try {
        await handler(held.task, { messageId: held.task.key, deliveryCount: 1 })
        held.delivery = { outcome: 'delivered' }
      } catch (error) {
        held.delivery = retry(error)
      }
      return new Response(null, { status: 204 })
    },
    isDuplicate: () => false,
  }
  const route = boardScheduler(vercelQueues({ topic: 'board', transport }))
  return Object.assign(route, {
    async deliver(task: ScheduledTask): Promise<Delivery> {
      const request = new Request('https://scheduler.invalid/', { method: 'POST' })
      const held: Handed = { task }
      handed.set(request, held)
      try {
        const response = await route(request)
        return held.delivery ?? retry(new Error(await response.text()))
      } catch (error) {
        return retry(error)
      }
    },
  })
}
