import { useEffect, useMemo, type ReactNode } from 'react'
import * as board from './board.ts'
import { setEditing } from './chrome.ts'
import { Composer } from './composer.tsx'
import { Feed } from './feed.tsx'
import { FilterChips, FilterControls, type Filters } from './filters.tsx'
import { Messages, Pendings, type RowOptions } from './message.tsx'
import { Link, useTypeToFocus } from './nav.tsx'
import { filtering, lastOwn, matches, mentionables, recent, type State } from './store.ts'
import { Header, type KnownLabels } from './ui.tsx'

/** The latest across every channel, or of what the page has loaded where the board can't say. */
export function Activity(props: { state: State; options: RowOptions; known: KnownLabels; lead: ReactNode; filters: Filters }) {
  const { state, options, known, lead } = props
  const { filter } = props.filters
  useTypeToFocus('main')
  const key = JSON.stringify(filter)
  useEffect(() => {
    if (filtering(filter)) void board.loadFiltered(undefined, filter)
  }, [key])
  const messages = useMemo(
    () => recent(state, 200, filtering(filter) ? (m) => matches(state, m, filter) : undefined),
    [state.messages, state.ops, state.actors, key],
  )
  const pending = filtering(filter) ? [] : state.pending.filter((post) => post.re === null)
  return (
    <>
      <Header title="activity" meta={state.activityRefused === null ? 'the latest across every channel' : 'the latest of what this page has loaded'} live={state.live} lead={lead}>
        <FilterControls filters={props.filters} />
      </Header>
      <FilterChips filter={filter} onChange={props.filters.setFilter} />
      <Feed scope="activity" first={messages[0]?.id ?? ''} last={`${messages.at(-1)?.id ?? ''}+${pending.length}`}>
        {/* A board that can't read its feed's newest events across channels: its own words, where they would be. */}
        {state.activityRefused !== null && <p className="empty error">{state.activityRefused}</p>}
        {state.activityRefused === null && messages.length === 0 && pending.length === 0 && (
          <p className="empty">{filtering(filter) ? 'nothing matches these filters' : state.cursor === null ? 'loading…' : 'nothing here yet: start a thread below'}</p>
        )}
        <Messages
          messages={messages}
          now={options.now}
          options={{
            ...options,
            context: (m) => (
              <span className="where">
                {m.re === null ? 'in ' : 'replied in '}
                <Link to={`/c/${m.channel}${m.re === null ? '' : `?thread=${m.re}`}`}>#{m.channel}</Link>
              </span>
            ),
          }}
        />
        <Pendings posts={pending} me={state.me!} after={messages.at(-1)} />
      </Feed>
      <Composer
        scope="activity"
        role="main"
        placeholder="start a thread…"
        known={known}
        people={mentionables(state)}
        channels={Object.keys(state.channels).sort()}
        tasks={{ state }}
        onSend={({ text, noSync, channel, labels, files, task, later }) => void board.send({ channel, re: null, text, noSync, labels, files, ...(task ? { task } : {}), ...(later ? { later } : {}) })}
        onEditLast={() => {
          const mine = lastOwn(messages, state.me!.actor)
          if (mine) setEditing(mine.id)
        }}
      />
    </>
  )
}
