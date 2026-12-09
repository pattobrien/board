import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

const entry = pathToFileURL(resolve(import.meta.dirname, '../dist/inspect-client.mjs')).href

const BROWSER = ['document', 'window', 'self', 'location', 'history', 'navigator', 'localStorage', 'sessionStorage', 'Notification', 'addEventListener', 'removeEventListener', 'requestAnimationFrame']

/**
 * Imports the built entry in a Node process whose browser globals record each read by board's own
 * code, and answers what was read and what it exports. A dependency's guarded probe (zod checks
 * `navigator` for Cloudflare) isn't board's.
 */
function importInNode(): { read: string[]; exports: string[] } {
  const script = `
    const read = []
    for (const name of ${JSON.stringify(BROWSER)})
      Object.defineProperty(globalThis, name, { configurable: true, get() { if (!new Error().stack.split('\\n')[2].includes('/node_modules/')) read.push(name) } })
    const client = await import(${JSON.stringify(entry)})
    process.stdout.write(JSON.stringify({ read, exports: Object.keys(client) }))
  `
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', script], { encoding: 'utf8' }))
}

describe('@vercel/board/inspect/client off the page', () => {
  it('imports where there is no DOM, reading no browser global', () => {
    const { read, exports } = importInNode()
    expect(read).toEqual([])
    expect(exports).toEqual(expect.arrayContaining(['connect', 'useBoard', 'boot', 'send', 'base', 'mountAt', 'shared', 'store', 'openInbox', 'inspectorEntry']))
  })

  it('server-renders a component that reads the board and its toasts, as the initial state', async () => {
    const client = (await import(entry)) as typeof import('../src/inspect/client.ts')
    const Shell = () => {
      const state = client.useBoard()
      const toasts = client.useToasts()
      return createElement('p', null, `${state.live} ${Object.keys(state.channels).length} ${toasts.length}`)
    }
    expect(renderToString(createElement(Shell))).toBe('<p>connecting 0 0</p>')
  })

  it('parses a watcher tail as the board does', async () => {
    const client = (await import(entry)) as typeof import('../src/inspect/client.ts')
    expect(client.parseWatchTail('scratch --label agent=claude')).toEqual({ filters: { channel: 'scratch', label: [['agent', ['claude']]] }, all: false })
  })
})
