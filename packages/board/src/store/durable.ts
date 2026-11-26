import { a2Sqlite, type SqliteDriver, type SqliteStatement, type SqliteValue } from './a2-sqlite.ts'
import { ddl, sqlTables, type Db, type Sql } from './sql.ts'
import type { BoardStore } from './types.ts'

export type SqlStorageValue = ArrayBuffer | string | number | null

export type SqlStorage = {
  sql: { exec(query: string, ...bindings: SqlStorageValue[]): { toArray(): Record<string, SqlStorageValue>[] } }
  transactionSync<T>(closure: () => T): T
}

const numbered = (text: string) => text.replace(/\$(\d+)/g, '?$1')

const bound = (value: unknown): SqlStorageValue => {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' || typeof value === 'number' || value instanceof ArrayBuffer) return value
  if (value === null || value === undefined) return null
  throw new TypeError(`can't bind a ${typeof value} to a statement`)
}

export function durableSqlite(storage: SqlStorage): SqliteDriver {
  const rows = (text: string, params: SqliteValue[]) => storage.sql.exec(text, ...params).toArray()
  return {
    exec: (text) => void storage.sql.exec(text),
    prepare: <Row>(text: string): SqliteStatement<Row> => ({
      get: (...params) => rows(text, params)[0] as Row | undefined,
      all: (...params) => rows(text, params) as Row[],
      run(...params) {
        rows(text, params)
        return { changes: Number(rows('select changes() as changes', [])[0]?.changes ?? 0) }
      },
    }),
    transaction: (fn) => storage.transactionSync(fn),
  }
}

export function durableDb(storage: SqlStorage): Db {
  for (const statement of ddl()) storage.sql.exec(statement)
  const run = (query: Sql) => storage.sql.exec(numbered(query.text), ...query.values.map(bound)).toArray()
  return {
    all: async (query) => run(query),
    read: async (queries) => storage.transactionSync(() => queries.map(run)),
    commit: async (claim, writes) =>
      storage.transactionSync(() => {
        if (run(claim).length === 0) return false
        for (const write of writes) run(write)
        return true
      }),
    async close() {},
  }
}

export function durable(storage: SqlStorage): BoardStore {
  const tables = sqlTables(durableDb(storage))
  return { log: a2Sqlite(durableSqlite(storage)), tables, close: () => tables.close() }
}
