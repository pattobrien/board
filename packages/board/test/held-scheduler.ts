import { customScheduler, ScheduledTask, type Delivery } from '../src/backend-postgres/scheduler.ts'

/**
 * A scheduler written outside the package, on the entry it publishes alone: each task kept as JSON
 * under its key with when it's due, as a table would, until `fire` delivers the due ones.
 */
export function heldScheduler() {
  const rows = new Map<string, { task: string; dueAt: number }>()
  const scheduler = customScheduler({
    async schedule(task) {
      rows.set(task.key, { task: JSON.stringify(task), dueAt: task.dueAt })
    },
  })
  return {
    scheduler,
    /** The tasks it holds, as they come back out of storage. */
    held: () => [...rows.values()].map((row) => ({ ...ScheduledTask.parse(JSON.parse(row.task)), heldUntil: row.dueAt })),
    /** Delivers every task due by `now`: a delivered one is dropped, one to retry kept until its time. */
    async fire(now = Date.now()) {
      const deliveries: Delivery[] = []
      for (const [key, row] of [...rows].filter(([, row]) => row.dueAt <= now)) {
        const delivery = await scheduler.deliver(ScheduledTask.parse(JSON.parse(row.task)))
        if (delivery.outcome === 'delivered') rows.delete(key)
        else rows.set(key, { ...row, dueAt: delivery.at })
        deliveries.push(delivery)
      }
      return deliveries
    },
  }
}
