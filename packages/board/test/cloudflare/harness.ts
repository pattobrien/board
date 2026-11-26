import { DurableObject } from 'cloudflare:workers'
import { createLocalJWKSet } from 'jose'
import { board } from '@vercel/board'
import { oidcTokens } from '@vercel/board/access'
import { cloudflare } from '@vercel/board/backend-cloudflare'
import { durableDb, durableSqlite } from '../../src/store/durable.ts'
import fixture, { BoardObject as Fixture, type Env as FixtureEnv } from './worker.ts'

type Env = FixtureEnv & { WATCHED: DurableObjectNamespace<WatchedObject> }

const EVICT = '/__test/evict'
const WATCHED = '/watched'

const refused = (run: () => unknown) => {
  try {
    run()
    return false
  } catch {
    return true
  }
}

async function drivers(storage: DurableObjectStorage) {
  const sqlite = durableSqlite(storage)
  sqlite.exec('create table if not exists probe (id integer primary key, value text not null, flag integer) strict; delete from probe;')
  const insert = sqlite.prepare('insert into probe (id, value) values (?, ?)')
  const update = sqlite.prepare('update probe set value = ? where value = ?')
  const changes = [insert.run(1, 'a').changes, insert.run(2, 'a').changes, update.run('b', 'a').changes, update.run('c', 'missing').changes]
  const rolledBack = refused(() =>
    sqlite.transaction(() => {
      insert.run(3, 'kept only if the transaction is')
      insert.run(3, 'a second row under the same key')
    }),
  )

  const db = durableDb(storage)
  const claim = (id: number) => ({ text: 'insert into probe (id, value) values ($1, $2) on conflict (id) do nothing returning 1 as claimed', values: [id, 'claimed'] })
  const committed = await db.commit(claim(4), [{ text: 'update probe set flag = $2, value = $3 where id = $1', values: [4, true, 'written'] }])
  const again = await db.commit(claim(4), [{ text: 'update probe set value = $2 where id = $1', values: [4, 'written twice'] }])
  const undone = await db.commit(claim(5), [{ text: 'insert into probe (id, value) values ($1, $2)', values: [1, 'a row under a key that is taken'] }]).then(
    () => false,
    () => true,
  )
  const [counted, rows] = await db.read([
    { text: 'select count(*) as rows from probe', values: [] },
    { text: 'select id, value, flag from probe where id >= $1 order by id', values: [1] },
  ])
  return {
    changes,
    rolledBack,
    committed,
    again,
    undone,
    counted,
    rows,
    one: sqlite.prepare<{ value: string }>('select value from probe where id = ?').get(2),
    none: sqlite.prepare<{ value: string }>('select value from probe where id = ?').get(9) ?? null,
  }
}

export class BoardObject extends Fixture {
  instance = crypto.randomUUID()
  alarms = 0

  override async fetch(request: Request) {
    const { pathname } = new URL(request.url)
    if (pathname === EVICT) this.ctx.abort('evicted by a test')
    if (pathname === '/__test/instance') return Response.json({ instance: this.instance, alarms: this.alarms })
    if (pathname === '/__test/drivers') return Response.json(await drivers(this.ctx.storage))
    return super.fetch(request)
  }

  override alarm() {
    this.alarms += 1
    return super.alarm()
  }
}

export class WatchedObject extends DurableObject<Env> {
  backend = cloudflare({ storage: this.ctx.storage })
  team = board({
    backend: this.backend,
    url: this.env.BOARD_URL.replace('/api/board', `${WATCHED}/api/board`),
    authenticate: oidcTokens({ local: { issuer: this.env.BOARD_ISSUER, jwks: createLocalJWKSet(JSON.parse(this.env.BOARD_JWKS)) } }),
    watch: {
      flaky: {
        tail: 'watched',
        run: async ({ event, board }) => {
          if (event.type !== 'message.posted' || !event.message || event.message.re !== null) return
          const attempts = (this.ctx.storage.kv.get<number>('attempts') ?? 0) + 1
          this.ctx.storage.kv.put('attempts', attempts)
          if (attempts === 1) throw new Error('the watcher fails its first attempt')
          await board.reply(event.message.id, `answered on attempt ${attempts}`)
        },
      },
    },
  })

  override async fetch(request: Request) {
    const { pathname } = new URL(request.url)
    if (pathname === `${WATCHED}${EVICT}`) this.ctx.abort('evicted by a test')
    if (pathname === `${WATCHED}/__test/attempts`) return Response.json({ attempts: this.ctx.storage.kv.get<number>('attempts') ?? 0 })
    return this.team.fetch(request)
  }

  override alarm() {
    return this.backend.alarm()
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    const answer = () => (pathname.startsWith(`${WATCHED}/`) ? env.WATCHED.getByName('watched').fetch(request) : fixture.fetch(request, env))
    if (!pathname.endsWith(EVICT)) return answer()
    await answer().catch(() => null)
    return new Response(null, { status: 204 })
  },
} satisfies ExportedHandler<Env>
