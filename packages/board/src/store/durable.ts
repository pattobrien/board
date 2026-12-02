import { a2Sqlite, type SqliteDriver, type SqliteStatement, type SqliteValue } from './a2-sqlite.ts'
import { ddl, sqlTables, type Db, type Sql } from './sql.ts'
import type { BoardStore } from './types.ts'

export type SqlStorageValue = ArrayBuffer | string | number | null

export type SqlStorage = {
  sql: { exec(query: string, ...bindings: SqlStorageValue[]): { toArray(): Record<string, SqlStorageValue>[] } }
  transactionSync<T>(closure: () => T): T
}

const BINDINGS_MAX = 100

const bound = (value: unknown): SqlStorageValue => {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' || typeof value === 'number' || value instanceof ArrayBuffer) return value
  if (value === null || value === undefined) return null
  throw new TypeError(`can't bind a ${typeof value} to a statement`)
}

const element = (index: number) => `(?1 ->> ${index})`

function packed(values: SqlStorageValue[]): [string] {
  if (values.some((value) => value instanceof ArrayBuffer)) throw new TypeError(`can't bind more than ${BINDINGS_MAX} values with a buffer among them`)
  return [JSON.stringify(values)]
}

function numbered(query: Sql): { text: string; bindings: SqlStorageValue[] } {
  const values = query.values.map(bound)
  return values.length <= BINDINGS_MAX
    ? { text: query.text.replace(/\$(\d+)/g, '?$1'), bindings: values }
    : { text: query.text.replace(/\$(\d+)/g, (_, position: string) => element(Number(position) - 1)), bindings: packed(values) }
}

function positional(text: string, values: SqliteValue[]): { text: string; bindings: SqlStorageValue[] } {
  if (values.length <= BINDINGS_MAX) return { text, bindings: values }
  let position = 0
  const rewritten = text.replace(/'(?:[^']|'')*'|\?/g, (token) => (token === '?' ? element(position++) : token))
  return { text: rewritten, bindings: packed(values) }
}

export function durableSqlite(storage: SqlStorage): SqliteDriver {
  const rows = (query: string, params: SqliteValue[]) => {
    const { text, bindings } = positional(query, params)
    return storage.sql.exec(text, ...bindings).toArray()
  }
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
  for (const statement of ddl('sqlite')) storage.sql.exec(statement)
  const run = (query: Sql) => {
    const { text, bindings } = numbered(query)
    return storage.sql.exec(text, ...bindings).toArray()
  }
  return {
    dialect: 'sqlite',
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
