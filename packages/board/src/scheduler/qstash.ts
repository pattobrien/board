import { qstash as a2QStash } from 'experimental-a2/scheduler-qstash'
import { boardScheduler, type Scheduler } from './board.ts'

export type QStashSchedulerOptions = {
  /** The URL its route is mounted at, which QStash calls and signs each delivery for. */
  url: string
  /** The QStash token. Default `QSTASH_TOKEN`. */
  token?: string
  /** The QStash signing key. Default `QSTASH_CURRENT_SIGNING_KEY`. */
  currentSigningKey?: string
  /** The next QStash signing key. Default `QSTASH_NEXT_SIGNING_KEY`. */
  nextSigningKey?: string
}

/**
 * QStash as a board's scheduler (`npm i @upstash/qstash`): scheduled messages, leases running
 * out, and watchers' and sync's retries go out on time with nothing running, each to `url`.
 * It's also the route QStash calls: mount it as `POST` in a route of its own, at `url`.
 */
export function qstash(options: QStashSchedulerOptions): Scheduler {
  if (!options.url) throw new TypeError('qstash() needs url: where its route is mounted')
  return boardScheduler(
    a2QStash({ url: options.url, token: options.token, currentSigningKey: options.currentSigningKey, nextSigningKey: options.nextSigningKey }),
  )
}
