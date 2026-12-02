import { describe, expect, it } from 'vitest'
import { block } from '../src/contract/blocks.ts'
import type { SchemaInput } from '../src/server/index.ts'
import { memory } from '../src/store/memory.ts'
import { caller, deploymentToken, personToken, testBoard } from './harness.ts'

const ISSUE: SchemaInput = {
  name: 'linear-issue',
  version: 1,
  description: 'A Linear issue, by its key.',
  schema: { type: 'object', required: ['key', 'state'], additionalProperties: false, properties: { key: { type: 'string' }, state: { enum: ['todo', 'done'] } } },
}

const ids = (body: { schemas: { id: string }[] }) => body.schemas.map((schema) => schema.id)

describe('board({ schemas })', () => {
  it("checks a block against a declared schema on the board's first write, whoever writes it", async () => {
    const board = testBoard({ schemas: [ISSUE] })
    // A deployment of another project may post, but may not register schemas.
    const deployment = caller(board.fetch, await deploymentToken())
    const posted = await deployment('POST', '/messages', { channel: 'issues', text: block('linear-issue@1', { key: 'ENG-1', state: 'todo' }) })
    expect(posted.status).toBe(201)
    expect(posted.body.message.blocks).toEqual([{ schema: 'linear-issue', version: 1, data: { key: 'ENG-1', state: 'todo' } }])
    expect(await deployment('POST', '/messages', { channel: 'issues', text: block('linear-issue@1', { key: 'ENG-2', state: 'doing' }) })).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_block' } },
    })
  })

  it("lists a declared schema as the board's own, after the built-ins", async () => {
    const board = testBoard({ schemas: [ISSUE] })
    const julian = caller(board.fetch, await personToken())
    expect(ids((await julian('GET', '/schemas')).body)).toEqual(['git-commit@1', 'vercel-deployment@1', 'linear-issue@1'])
    expect((await julian('GET', '/schemas/linear-issue@1')).body.schema).toMatchObject({ ...ISSUE, id: 'linear-issue@1', builtIn: false })
    expect((await board.schemas()).map((schema) => schema.id)).toEqual(['git-commit@1', 'vercel-deployment@1', 'linear-issue@1'])
    expect(await board.schema('linear-issue@1')).toMatchObject({ ...ISSUE, builtIn: false })
  })

  it('declares again as a no-op for every board() over the same store', async () => {
    const store = memory()
    const first = testBoard({ store, schemas: [ISSUE] })
    const made = await first.schema('linear-issue@1')
    const reordered = { ...ISSUE, schema: Object.fromEntries(Object.entries(ISSUE.schema).reverse()) }
    for (const declared of [ISSUE, reordered]) {
      const again = testBoard({ store, schemas: [declared] })
      expect((await again.post('issues', block('linear-issue@1', { key: 'ENG-1', state: 'done' }))).blocks).toHaveLength(1)
      expect(await again.schema('linear-issue@1')).toEqual(made)
      expect((await again.schemas()).filter((schema) => schema.name === 'linear-issue')).toEqual([made])
    }
  })

  it('refuses to serve where the store holds a declared version with another definition or description', async () => {
    const store = memory()
    await testBoard({ store, schemas: [ISSUE] }).schemas()
    const changes = [
      ['definition', { ...ISSUE, schema: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } } }],
      ['description', { ...ISSUE, description: 'Something else.' }],
    ] as const
    for (const [differs, declared] of changes) {
      const conflicting = testBoard({ store, schemas: [declared] })
      const julian = caller(conflicting.fetch, await personToken())
      const answer = await julian('GET', '/schemas')
      expect(answer).toMatchObject({ status: 409, body: { error: { code: 'schema_immutable' } } })
      expect(answer.body.error.message).toContain('linear-issue@1')
      expect(answer.body.error.message).toContain(`another ${differs}`)
      expect(await julian('POST', '/messages', { channel: 'issues', text: 'hello' })).toMatchObject({ status: 409, body: { error: { code: 'schema_immutable' } } })
      await expect(conflicting.post('issues', block('linear-issue@1', { key: 'ENG-1', state: 'todo' }))).rejects.toMatchObject({ code: 'schema_immutable', status: 409 })
    }
    expect(await testBoard({ store }).schema('linear-issue@1')).toMatchObject(ISSUE)
  })

  it.each([
    ['a name that is not one', { ...ISSUE, name: 'Linear Issue' }, /"Linear Issue@1": a schema name is/],
    ["a built-in's name", { ...ISSUE, name: 'git-commit' }, /"git-commit@1": git-commit is a built-in schema/],
    ['version 0', { ...ISSUE, version: 0 }, /"linear-issue@0": a schema version is a whole number from 1 to 99,999/],
    ['a version past the last', { ...ISSUE, version: 100_000 }, /"linear-issue@100000": a schema version is a whole number/],
    ['a version that is not whole', { ...ISSUE, version: 1.5 }, /"linear-issue@1.5": a schema version is a whole number/],
    ['a definition not of an object', { ...ISSUE, schema: { type: 'string' } }, /"linear-issue@1": a schema describes a JSON object/],
    ['a definition with a keyword the board refuses', { ...ISSUE, schema: { type: 'object', properties: { key: { type: 'string', pattern: '^ENG-' } } } }, /"linear-issue@1": .*pattern/],
    ['an empty description', { ...ISSUE, description: '' }, /"linear-issue@1": a schema description is 1 to 2,000 characters/],
    ['a description past the longest', { ...ISSUE, description: 'x'.repeat(2001) }, /"linear-issue@1": a schema description is 1 to 2,000 characters/],
  ])('refuses %s when board() is made', (_, declared, message) => {
    expect(() => testBoard({ schemas: [declared] })).toThrow(message)
  })

  it('refuses one version declared twice when board() is made, whatever its definitions', () => {
    expect(() => testBoard({ schemas: [ISSUE, { ...ISSUE }] })).toThrow(/"linear-issue@1": it is declared twice/)
    expect(() => testBoard({ schemas: [ISSUE, { ...ISSUE, version: 2 }] })).not.toThrow()
  })
})
