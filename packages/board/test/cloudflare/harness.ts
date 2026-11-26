import { durableDb, durableSqlite } from '../../src/store/durable.ts'
import fixture, { BoardObject as Fixture, type Env } from './worker.ts'

const EVICT = '/__test/evict'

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

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== EVICT) return fixture.fetch(request, env)
    await fixture.fetch(request, env).catch(() => null)
    return new Response(null, { status: 204 })
  },
} satisfies ExportedHandler<Env>
