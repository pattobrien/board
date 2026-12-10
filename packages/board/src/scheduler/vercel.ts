import { vercelQueues as a2VercelQueues } from 'experimental-a2/scheduler-vercel'
import { boardScheduler, type Scheduler } from './board.ts'

export type VercelQueuesOptions = {
  /** The queue topic its timers go on, `[A-Za-z0-9_-]+`: the one the scheduler route's trigger names. Default `board`. */
  topic?: string
}

/**
 * Vercel Queues as a board's scheduler (`npm i @vercel/queue`): scheduled messages, leases running
 * out, and watchers' and sync's retries go out on time with nothing running, each to the
 * deployment that armed it. It's also the route the topic calls: mount it as `POST` in a route of
 * its own, which `vercel.json` gives a `queue/v2beta` trigger on the topic.
 */
export function vercelQueues(options: VercelQueuesOptions = {}): Scheduler {
  return boardScheduler(a2VercelQueues({ topic: options.topic ?? 'board' }))
}
