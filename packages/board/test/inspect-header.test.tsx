import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { StateMark } from '../inspector/task.tsx'
import { Header } from '../inspector/ui.tsx'

// What a view's header and a task's state say on the inspector's page, rendered as the page renders them.

/** The header's title, as it reads. */
const title = (given: string) => renderToStaticMarkup(<Header title={given} />).match(/<span class="title">([^<]*)/)?.[1]

describe("a label on the inspector's page", () => {
  it("starts a view's name with a capital, a page of your own included, and leaves a channel's as it is", () => {
    expect(title('Tasks')).toBe('Tasks')
    expect(title('home')).toBe('Home')
    expect(title('#web')).toBe('#web')
  })

  it("starts a task's state with a capital where it's shown, and keeps the board's word for its class", () => {
    const mark = renderToStaticMarkup(<StateMark state="claimed" />)
    expect(mark).toMatch(/^<span class="task-state claimed">/)
    expect(mark).toMatch(/>Claimed<\/span>$/)
  })
})
