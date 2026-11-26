import { DatabaseSync } from 'node:sqlite'
import type { SqliteDriver, SqliteStatement } from '../src/store/a2-sqlite.ts'

/** The ported log store's driver on `node:sqlite`, so Node's tests run the same store a Durable Object does. */
export function nodeSqlite(path: string): SqliteDriver & { close(): void } {
  const db = new DatabaseSync(path)
  return {
    exec: (sql) => db.exec(sql),
    prepare<Row>(sql: string): SqliteStatement<Row> {
      const statement = db.prepare(sql)
      return {
        get: (...params) => statement.get(...params) as Row | undefined,
        all: (...params) => statement.all(...params) as Row[],
        run: (...params) => statement.run(...params),
      }
    },
    transaction(fn) {
      db.exec('begin immediate')
      try {
        const result = fn()
        db.exec('commit')
        return result
      } catch (error) {
        db.exec('rollback')
        throw error
      }
    },
    close: () => db.close(),
  }
}
