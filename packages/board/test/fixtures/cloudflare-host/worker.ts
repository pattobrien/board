import page from '@vercel/board/inspect/page'
import { memory } from 'experimental-a2/store-memory'
import { createLocalJWKSet } from 'jose'
import { bearerTokens, callers, cloudflareAccess, inspector, person, project, type CloudflareAccess, type InspectorHandler } from '../../../src/cloudflare/index.ts'
import { a2 } from '../../../src/server/a2.ts'
import { board, type Board } from '../../../src/server/index.default.ts'
import { ddl, sqlTables, type Db, type Sql } from '../../../src/store/sql.ts'

type SqlStorage = { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } }
type ObjectState = { storage: { sql: SqlStorage; transactionSync<T>(closure: () => T): T } }
type BoardNamespace = { getByName(name: string): { fetch(request: Request): Promise<Response> } }

type Env = {
  BOARD: BoardNamespace
  BOARD_URL: string
  ACCESS_TEAM: string
  ACCESS_AUD: string
  ACCESS_JWKS: string
  OWNER_EMAIL: string
  OWNER_TOKEN: string
  CI_TOKEN: string
}

const MOUNT = '/api/board'

function tablesAsShortLivedAsTheLog({ storage }: ObjectState): Db {
  const run = (query: Sql) =>
    storage.sql.exec(query.text.replace(/\$(\d+)/g, '?$1'), ...query.values.map((value) => (typeof value === 'boolean' ? Number(value) : (value ?? null)))).toArray()
  const kept = storage.sql.exec("select name from sqlite_master where type = 'table' and name like 'board!_%' escape '!'").toArray()
  for (const { name } of kept) storage.sql.exec(`drop table "${String(name)}"`)
  for (const statement of ddl('sqlite')) storage.sql.exec(statement)
  return {
    dialect: 'sqlite',
    all: async (query) => run(query),
    read: async (queries) => queries.map(run),
    commit: async (claim, writes) =>
      storage.transactionSync(() => {
        if (run(claim).length === 0) return false
        writes.forEach(run)
        return true
      }),
    close: async () => {},
  }
}

let access: CloudflareAccess | undefined
const accessOf = (env: Env) => (access ??= cloudflareAccess({ team: env.ACCESS_TEAM, audience: env.ACCESS_AUD, jwks: createLocalJWKSet(JSON.parse(env.ACCESS_JWKS)) }))

export class BoardObject {
  readonly team: Board

  constructor(state: ObjectState, env: Env) {
    this.team = board({
      backend: a2({ store: { log: memory(), tables: sqlTables(tablesAsShortLivedAsTheLog(state)), close: async () => {} } }),
      url: env.BOARD_URL,
      basePath: MOUNT,
      authenticate: callers(
        accessOf(env),
        bearerTokens([
          { token: env.OWNER_TOKEN, principal: person(env.OWNER_EMAIL) },
          { token: env.CI_TOKEN, principal: project('prj_ci') },
        ]),
      ),
    })
  }

  fetch(request: Request): Promise<Response> {
    return this.team.fetch(request)
  }
}

let inspect: InspectorHandler | undefined

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === MOUNT || pathname.startsWith(`${MOUNT}/`)) return env.BOARD.getByName('board').fetch(request)
    inspect ??= inspector({ page, url: env.BOARD_URL, access: accessOf(env), fetch: (sent) => env.BOARD.getByName('board').fetch(sent) })
    return inspect(request)
  },
}
