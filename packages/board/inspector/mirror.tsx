import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ManagedSyncView } from '@vercel/board'
import * as board from './board.ts'
import { LOGOS } from './logos.ts'
import { asksMirrors, mirrorCommands, mirrorOf, type State } from './store.ts'
import { fieldMenu, Panel } from './ui.tsx'
import { said } from './words.ts'

// A channel mirrored in Slack: a sync the board runs itself, through Vercel's Slack app, with no
// deployment and no connector of yours. Someone asks for it here, and nothing syncs until someone
// in the Slack channel accepts it there.

/** Slack's mark, in the color of the text around it. */
export const SlackMark = ({ size = 14 }: { size?: number }) => (
  <svg className="slack-mark" viewBox="0 0 24 24" width={size} height={size} aria-hidden>
    <path d={LOGOS.slack} fill="currentColor" />
  </svg>
)

/** The Slack channel a sync mirrors, as people write it: its name when the board kept one, else its ID. */
export const slackOf = (sync: ManagedSyncView): string => (sync.slack?.name ? `#${sync.slack.name}` : (sync.slack?.channel ?? 'Slack'))

/** What someone in the Slack channel pastes there to accept a mirror. */
export const acceptCommand = (sync: ManagedSyncView): string => `/vercel board sync accept ${sync.id}`

/**
 * A mirror is accepted, and stopped, in Slack, and nothing in the feed says so: the page reads the
 * board's syncs again each time it's looked at, unless the board said it runs none. A first read
 * that failed is read again here too. Once, in the app.
 */
export function useMirrors() {
  const last = useRef(0)
  useEffect(() => {
    // Coming back fires both events at once: one read, not two.
    const again = () => {
      if (!board.runsSyncs() || document.visibilityState !== 'visible' || Date.now() - last.current < 1_000) return
      last.current = Date.now()
      void board.loadSyncs()
    }
    addEventListener('focus', again)
    document.addEventListener('visibilitychange', again)
    return () => {
      removeEventListener('focus', again)
      document.removeEventListener('visibilitychange', again)
    }
  }, [])
}

function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="mirror-command">
      <code>{text}</code>
      <button
        type="button"
        className="tool"
        title={copied ? 'copied' : 'copy'}
        aria-label={copied ? 'copied' : 'copy'}
        onClick={() =>
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }
      >
        {copied ? <Check size={14} strokeWidth={1.75} /> : <Copy size={14} strokeWidth={1.75} />}
      </button>
    </div>
  )
}

/** Names the Slack channel, and asks. What the board refuses (the app isn't in the channel, there's no such channel) is said under the field, in its words. */
function MirrorForm({ channel, suggest }: { channel: string; suggest: string }) {
  const [slack, setSlack] = useState(suggest)
  const [asking, setAsking] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const ask = async () => {
    const name = slack.trim()
    if (!name || asking) return
    setAsking(true)
    setRefused(null)
    try {
      await board.mirror(channel, name)
    } catch (error) {
      setRefused(said(error))
    } finally {
      setAsking(false)
    }
  }
  return (
    <form
      className="ask"
      onSubmit={(event) => {
        event.preventDefault()
        void ask()
      }}
      {...fieldMenu}
    >
      <label className="suggest">
        <input autoFocus value={slack} placeholder="Slack channel: #web" spellCheck={false} onChange={(event) => setSlack(event.target.value)} />
      </label>
      <p className="hint">Vercel's Slack app has to be in the channel: /invite @Vercel. Nothing syncs until someone there accepts it.</p>
      {refused && <p className="hint refused">{refused}</p>}
      <button type="submit" className="send small" disabled={asking || slack.trim() === ''}>
        {asking ? 'asking…' : 'mirror'}
      </button>
    </form>
  )
}

/**
 * Where the page writes as a project, which the board takes no mirror from: names the Slack channel,
 * and says the commands that ask for the mirror from a terminal, as whoever runs them. They're said
 * only once they name this board, this channel and a Slack channel in plain words: until then, what's missing.
 */
function MirrorCommand({ channel, suggest, state }: { channel: string; suggest: string; state: State }) {
  const [slack, setSlack] = useState(suggest)
  const unknown = state.discovery === null
  // The board didn't say where it is as the page opened: it's asked again as this does.
  useEffect(() => {
    if (unknown) void board.loadDiscovery()
  }, [unknown])
  const asked = mirrorCommands(state.discovery, channel, slack, channel in state.channels)
  const without = 'without' in asked ? asked.without : null
  return (
    <div className="ask" {...fieldMenu}>
      <p>A mirror is asked for as yourself, and this page writes as its project. Name the Slack channel, for the command that asks for it from a terminal:</p>
      <label className="suggest">
        <input autoFocus value={slack} placeholder="Slack channel: #web" spellCheck={false} onChange={(event) => setSlack(event.target.value)} />
      </label>
      {'commands' in asked && asked.commands.map((command) => <CopyLine key={command} text={command} />)}
      {without === 'name' && <p className="hint refused">A Slack channel's name is lowercase letters, digits, - and _. One in other letters is asked for by hand.</p>}
      {without === 'channel' && <p className="hint refused">#{channel} isn't a channel's name, so no command asks for its mirror.</p>}
      {without === 'board' && !unknown && <p className="hint refused">This board isn't one a command finds by its address.</p>}
      {without === 'board' && unknown && (
        <>
          <p className="hint refused">The board hasn't said where it is, so no command names it yet.</p>
          <button type="button" className="act" onClick={() => void board.loadDiscovery()}>
            ask again
          </button>
        </>
      )}
      <p className="hint">Vercel's Slack app has to be in the channel: /invite @Vercel. Nothing syncs until someone there accepts it.</p>
    </div>
  )
}

/**
 * A channel's mirror in Slack, and the way to ask for one: Slack's mark in the channel's header, or
 * with a `label`, a button of its own. It says where the mirror stands: none, waiting for the Slack
 * channel to accept it, running, or stopped. Nothing shows on a board that runs no syncs itself, or
 * where there's no mirror and you may not ask for one. A page that writes as a project can't ask at
 * all, so it says the command that does.
 */
export function Mirror({ channel, state, suggest = '', label }: { channel: string; state: State; suggest?: string; label?: string }) {
  const [open, setOpen] = useState(false)
  if (state.syncs === null || state.me === null) return null
  const sync = mirrorOf(state, channel)
  const viewer = board.viewerOf(state.me)
  // The board says a project may sync, for the syncs it runs itself: a mirror it still refuses it.
  const person = asksMirrors(state.me)
  const may = person && (viewer.may('sync', channel) || viewer.may('manage', channel))
  if (!sync && !may && person) return null
  const slack = sync ? slackOf(sync) : ''
  const title = !sync ? 'mirror in Slack' : sync.state === 'active' ? `mirrored in ${slack}` : sync.state === 'pending' ? `waiting for ${slack} to accept` : `its mirror in ${slack} stopped`
  return (
    <Panel
      title={title}
      trigger={
        label ? (
          <>
            <SlackMark /> {label}
          </>
        ) : (
          <SlackMark size={15} />
        )
      }
      triggerClass={label ? 'button secondary' : `tool mirror${sync ? ` ${sync.state}` : ''}`}
      triggerTitle={title}
      align={label ? 'start' : 'end'}
      open={open}
      onOpenChange={setOpen}
    >
      <div className="mirror-panel">
        {sync?.state === 'active' && (
          <>
            <p>
              What's said in #{channel} shows in {slack}, and what's said there shows here.
            </p>
            {may && (
              <button type="button" className="act danger" onClick={() => void board.unmirror(sync.id)}>
                stop mirroring
              </button>
            )}
          </>
        )}
        {sync?.state === 'pending' && (
          <>
            <p>Nothing syncs until someone in {slack} accepts it. They paste this there:</p>
            <CopyLine text={acceptCommand(sync)} />
            {may && (
              <button type="button" className="act" onClick={() => void board.unmirror(sync.id)}>
                take it back
              </button>
            )}
          </>
        )}
        {sync?.state === 'paused' && <p>{sync.reason ?? `Its mirror in ${slack} stopped.`}</p>}
        {(!sync || sync.state === 'paused') && may && <MirrorForm channel={channel} suggest={sync ? slack : suggest} />}
        {(!sync || sync.state === 'paused') && !person && <MirrorCommand channel={channel} suggest={sync ? slack : suggest} state={state} />}
      </div>
    </Panel>
  )
}
