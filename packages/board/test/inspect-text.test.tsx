import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Text } from '../inspector/message.tsx'

// What a message's text reads as on the inspector's page, rendered as the page renders it.

/** What the page shows of `text`, as its reader reads it: the words, without the markup. */
const shown = (text: string, names: Record<string, string>) => renderToStaticMarkup(<Text text={text} names={names} />).replace(/<[^>]+>/g, '')

describe("a message's text on the inspector's page", () => {
  it('shows an exact mention by its name, or its ID with none, and one left open as it is written', () => {
    const names = { 'vercel:user:ada': 'Ada', 'vercel:user:bob': 'Bob' }
    expect(shown('cc @[vercel:user:ada] and @[vercel:user:bob, then @[slack:T1:U2]', names)).toBe('cc @Ada and @[vercel:user:bob, then @slack:T1:U2')
  })
})
