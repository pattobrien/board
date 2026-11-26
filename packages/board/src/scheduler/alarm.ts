import {
  deliverSchedulerAppend,
  deliverSchedulerClear,
  type A2Scheduler,
  type DrainableServer,
  type SchedulerTask,
} from 'experimental-a2/server'
import type { SqlStorage } from '../store/durable.ts'

export type AlarmStorage = SqlStorage & {
  getAlarm(): Promise<number | null>
  setAlarm(scheduledTime: number): Promise<void>
}

export type AlarmScheduler = A2Scheduler & {
  alarm(): Promise<void>
  resume(): Promise<void>
}

const SCHEMA = `
create table if not exists board_scheduler_tasks (
  key      text    not null primary key,
  due_at   integer not null,
  attempts integer not null default 0,
  task     text    not null
) strict;

create index if not exists board_scheduler_tasks_due on board_scheduler_tasks (due_at);
`

const MAX_ATTEMPTS = 20
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 5 * 60 * 1_000
const MAX_DELAY = 2 ** 31 - 1

const keyOf = (task: SchedulerTask) =>
  task.kind === 'drain' ? `drain\u001f${task.contract}\u001f${task.sessionId}\u001f${task.dueAt}` : `${task.kind}\u001f${task.contract}\u001f${task.id}`

export function alarmScheduler(storage: AlarmStorage): AlarmScheduler {
  const { sql } = storage
  sql.exec(SCHEMA)

  let servers: readonly DrainableServer[] = []
  const running = new Map<string, Promise<void>>()
  const rescheduled = new Set<string>()
  let pumping: Promise<void> | null = null
  let looping = false
  let armed: number | null = null
  let wake: (() => void) | null = null

  async function run(task: SchedulerTask) {
    const server = servers.find((candidate) => candidate.contract.name === task.contract)
    if (!server) throw new Error(`no server for contract ${task.contract}: mount it with scheduler.handler(...)`)
    if (task.kind === 'drain') await server.drain(task.sessionId)
    else if (task.kind === 'append') await deliverSchedulerAppend(server, task)
    else await deliverSchedulerClear(server, task)
  }

  async function arm() {
    const earliest = sql
      .exec('select key, due_at from board_scheduler_tasks order by due_at, key limit ?', running.size + 1)
      .toArray()
      .find((row) => !running.has(String(row.key)))
    if (!earliest) return
    const at = Math.max(Number(earliest.due_at), Date.now())
    if (armed !== null && armed <= at) return
    armed = at
    await storage.setAlarm(at)
  }

  function settle(key: string, attempts: number, failure: { error: unknown } | null) {
    running.delete(key)
    const again = rescheduled.delete(key)
    if (failure === null) {
      if (!again) sql.exec('delete from board_scheduler_tasks where key = ?', key)
    } else if (attempts + 1 >= MAX_ATTEMPTS) {
      console.error(`[board] a scheduled task failed ${MAX_ATTEMPTS} times, and is dropped:`, failure.error)
      sql.exec('delete from board_scheduler_tasks where key = ?', key)
    } else {
      console.error('[board] a scheduled task failed, and is tried again:', failure.error)
      const retryAt = Date.now() + Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS)
      sql.exec('update board_scheduler_tasks set attempts = ?, due_at = ? where key = ?', attempts + 1, retryAt, key)
    }
    wake?.()
  }

  function start(key: string, attempts: number, task: SchedulerTask) {
    running.set(
      key,
      run(task).then(
        () => settle(key, attempts, null),
        (error: unknown) => settle(key, attempts, { error }),
      ),
    )
  }

  const waitUntil = (at: number | null) =>
    new Promise<void>((resolve) => {
      const timer = at === null ? null : setTimeout(resolve, Math.min(Math.max(0, at - Date.now()), MAX_DELAY))
      wake = () => {
        if (timer !== null) clearTimeout(timer)
        resolve()
      }
    })

  async function pump() {
    looping = true
    armed = null
    try {
      for (;;) {
        const now = Date.now()
        for (const row of sql.exec('select key, attempts, task from board_scheduler_tasks where due_at <= ? order by due_at, key', now).toArray()) {
          const key = String(row.key)
          if (running.has(key)) continue
          const task: SchedulerTask = JSON.parse(String(row.task))
          start(key, Number(row.attempts), task)
        }
        if (running.size === 0) return
        const [next] = sql.exec('select min(due_at) as due_at from board_scheduler_tasks where due_at > ?', now).toArray()
        await waitUntil(next?.due_at == null ? null : Number(next.due_at))
      }
    } finally {
      looping = false
      wake = null
      await arm()
    }
  }

  return {
    async schedule(task) {
      const key = keyOf(task)
      if (running.has(key)) rescheduled.add(key)
      sql.exec('insert into board_scheduler_tasks (key, due_at, task) values (?, ?, ?) on conflict (key) do nothing', key, task.dueAt, JSON.stringify(task))
      if (looping) wake?.()
      else await arm()
    },
    alarm() {
      pumping ??= pump().finally(() => {
        pumping = null
      })
      return pumping
    },
    async resume() {
      if ((await storage.getAlarm()) !== null || looping) return
      armed = null
      await arm()
    },
    handler(...mounted) {
      servers = mounted
      return async () => new Response(null, { status: 204 })
    },
  }
}
