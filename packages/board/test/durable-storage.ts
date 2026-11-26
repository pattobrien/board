import { DatabaseSync } from 'node:sqlite'
import type { AlarmStorage } from '../src/scheduler/alarm.ts'

/** SQLite's limits in a Durable Object, as workerd sets them (`sqlite3_limit` in its `sqlite.c++`). */
const LIMITS = {
  length: 2 * 1024 * 1024,
  sqlLength: 100_000,
  column: 100,
  exprDepth: 100,
  compoundSelect: 5,
  vdbeOp: 250_000,
  functionArg: 127,
  attach: 0,
  likePatternLength: 50,
  variableNumber: 100,
  triggerDepth: 10,
}

const open = (path: string) => new DatabaseSync(path, { limits: LIMITS })

/** Whether this Node sets SQLite's limits (25.8 and later): before it, the storage below has Node's own. */
export const LIMITED = (() => {
  const db = open(':memory:')
  try {
    return (db as { limits?: { variableNumber?: number } }).limits?.variableNumber === LIMITS.variableNumber
  } finally {
    db.close()
  }
})()

const FORBIDDEN = /^\s*(begin|commit|rollback|savepoint|release|pragma)\b/i

/**
 * A SQLite-backed Durable Object's storage, as far as a board uses it, on `node:sqlite`: its
 * limits, `sql.exec` as it binds and refuses, `transactionSync`, and its one alarm, which `ring`
 * rings as the platform does once it's due.
 */
export function durableStorage(path = ':memory:') {
  const db = open(path)
  const state: { alarm: number | null } = { alarm: null }
  const storage: AlarmStorage = {
    sql: {
      exec(query, ...bindings) {
        if (FORBIDDEN.test(query)) throw new Error(`a Durable Object's SQLite takes no ${query.trim().split(/\s/)[0]}: use transactionSync`)
        for (const value of bindings)
          if (value !== null && typeof value !== 'string' && typeof value !== 'number' && !(value instanceof ArrayBuffer)) throw new TypeError(`a Durable Object's SQLite binds no ${typeof value}`)
        if (bindings.length === 0 && query.split(';').filter((statement) => statement.trim()).length > 1) {
          db.exec(query)
          return { toArray: () => [] }
        }
        const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, string | number | null>[]
        return { toArray: () => rows.map((row) => ({ ...row })) }
      },
    },
    transactionSync(closure) {
      db.exec('begin immediate')
      try {
        const result = closure()
        db.exec('commit')
        return result
      } catch (error) {
        db.exec('rollback')
        throw error
      }
    },
    getAlarm: async () => state.alarm,
    async setAlarm(at) {
      state.alarm = at
    },
  }
  return {
    storage,
    state,
    rows: (query: string) => db.prepare(query).all().map((row) => ({ ...row })),
    /** Rings the alarm if it's due: the platform clears it, then calls the object's `alarm()`. */
    async ring(object: { alarm(): Promise<void> }) {
      if (state.alarm === null || state.alarm > Date.now()) return false
      state.alarm = null
      await object.alarm()
      return true
    },
    close: () => db.close(),
  }
}
