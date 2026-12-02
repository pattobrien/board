import { alarmScheduler, type AlarmStorage } from './alarm.ts'
import { boardScheduler, type Scheduler } from './vercel.ts'

export type DurableAlarmStorage = AlarmStorage

export type DurableAlarms = Scheduler & {
  alarm(): Promise<void>
}

const ALARM_URL = 'https://durable-object.invalid/alarm'

export function durableAlarms(storage: DurableAlarmStorage): DurableAlarms {
  const engine = alarmScheduler(storage)
  const route = boardScheduler({
    schedule: (task) => engine.schedule(task),
    handler(...servers) {
      engine.handler(...servers)
      return async () => {
        await engine.alarm()
        return new Response(null, { status: 204 })
      }
    },
  })
  engine.resume().catch((error: unknown) => console.error("[board] the board's alarm isn't armed:", error))
  return Object.assign(route, {
    async alarm() {
      const response = await route(new Request(ALARM_URL, { method: 'POST' }))
      if (!response.ok) throw new Error(`the board didn't take its alarm: ${response.status} ${await response.text()}`)
    },
  })
}
