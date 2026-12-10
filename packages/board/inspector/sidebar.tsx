import { Activity, Check, ChevronDown, ChevronRight, ChevronsUpDown, Inbox, ListTodo, Lock, PanelLeftClose, Plus, Search, Settings } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import type { Me } from '@vercel/board'
import * as board from './board.ts'
import { toast } from './chrome.ts'
import { fold, useFolded } from './folds.ts'
import { JUMP_KEYS } from './jump.tsx'
import { Avatar } from './message.tsx'
import { SlackMark, slackOf } from './mirror.tsx'
import { inboxAt, Link, navigate, useLocation, useNow, type Page, type Route } from './nav.tsx'
import { groupOf, groupsOver, held, nest, type Group } from './nest.ts'
import { itemUnread, mirrorOf, namesOf, openTasks, threadItem, threadsHeld, unreadIn, type State } from './store.ts'
import { ContextMenuArea, Menu, MenuItem, MenuSeparator } from './ui.tsx'
import { boardWords, firstLine, shownName, unmarked, withNames } from './words.ts'

// --- sidebar -------------------------------------------------------------------------

/** How many of a channel's threads are listed under it: the ones last written in. The channel has the rest. */
const THREADS = 5

/** What folds a channel's threads away, beside what folds a group: a group's key is its path, which a channel's can be too. */
const threadsOf = (channel: string) => `#${channel}`

/** The board's views and its channels, each with its latest threads under it, and who you post as at its foot. `pages` are your own, listed first. */
export function Sidebar({ state, current, pages = [], onCollapse, onJump }: { state: State; current: Route; pages?: readonly Page[]; onCollapse: () => void; onJump: () => void }) {
  // What's unread is the inbox's to say: the same numbers in every browser.
  const now = useNow()
  const unread = useMemo(() => unreadIn(state, now), [state.inbox, now])
  // Where this browser keeps what you folded on this board.
  const here = state.discovery?.url ?? location.host
  const folded = useFolded(here)
  // The channels as the tree their paths make (`nest.ts`). The channels under no path lead it, under `channels`, which is there before any is: it's where one is made.
  const groups = useMemo(() => {
    const tree = nest(Object.keys(state.channels))
    return tree[0]?.path === '' ? tree : [{ path: '', label: '', channels: [], groups: [] }, ...tree]
  }, [state.channels])
  const active = current.view === 'channel' ? current.channel : null
  // How many of the items that reached you in a channel are unread, and nothing else: a number beside a channel is what waits there, never how much it holds.
  const waits = (path: string) => unread.channels.get(path) ?? 0
  // Each channel's threads, of what the page holds: the latest across the board, and what's been opened.
  const threads = useMemo(() => threadsHeld(state, THREADS), [state.messages, state.ops])
  const names = namesOf(state)
  const open = useLocation().thread
  /** What a thread is called in a list: its first line, as it reads, or the file it brought. */
  const called = (text: string, files: readonly { name: string }[] | undefined) => unmarked(firstLine(withNames(text, names))) || files?.[0]?.name || 'Untitled'
  const tasks = openTasks(state)
  const where = boardWords(state.discovery)
  const [adding, setAdding] = useState(false)
  const copy = (text: string) => void navigator.clipboard.writeText(text).then(() => toast(`Copied ${text}`))
  const row = (path: string) => {
    const news = waits(path)
    const mirror = mirrorOf(state, path)
    const under = threads.get(path) ?? []
    const shut = folded.includes(threadsOf(path))
    return (
      <div key={path}>
        <ContextMenuArea
          menu={
            <>
              <MenuItem onClick={() => copy(path)}>Copy name</MenuItem>
              <MenuItem onClick={() => copy(`vb read ${path}`)}>Copy vb read command</MenuItem>
            </>
          }
        >
          {/* The row is lit when the channel is open, and when the thread that's open is folded away under it: that's where the reader is. */}
          <div className={`item channel${news > 0 ? ' unread' : ''}`} data-current={(path === active && (open === null || shut || !under.some((root) => root.id === open))) || undefined}>
            <Link to={`/c/${path}`} className="link" current={path === active && open === null} title={path}>
              <span className="hash">#</span>
              <span className="name">{path.slice(path.lastIndexOf('/') + 1)}</span>
              {mirror?.state === 'active' && (
                <span className="mirrored" title={`Mirrored in ${slackOf(mirror)}`}>
                  <SlackMark size={11} />
                </span>
              )}
            </Link>
            {under.length > 0 && (
              <button type="button" className="fold" aria-expanded={!shut} aria-label={`Threads in ${path}`} title={shut ? 'Show its threads' : 'Hide its threads'} onClick={() => fold(here, [threadsOf(path)], !shut)}>
                {shut ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              </button>
            )}
            {news > 0 && (
              <span className="badge" title={`${news} unread in your inbox`}>
                {news}
              </span>
            )}
          </div>
        </ContextMenuArea>
        {/* Its threads, under it: the ones last written in, each by its first line. */}
        {under.length > 0 && !shut && (
          <div className="threads">
            {under.map((root) => {
              const title = called(root.text, root.attachments)
              // Unread as its item in the inbox is: a message that arrived, or what its task did.
              const item = threadItem(state, root.id)
              return (
                <Link key={root.id} to={`/c/${path}?thread=${root.id}`} className={`item thread${item && itemUnread(item) ? ' unread' : ''}`} current={path === active && open === root.id} title={title}>
                  <span className="name">{title}</span>
                </Link>
              )
            })}
          </div>
        )}
      </div>
    )
  }
  /**
   * A group of channels under its name, which folds it: its channels, then the groups under it, each
   * drawn the same way a step in. Folded, it says what the rows under it would: how much is unread
   * there, or else how many channels it holds, and that you're in one of them.
   */
  const group = (one: Group): ReactNode => {
    const under = held(one)
    const shut = under.length > 0 && folded.includes(one.path)
    const news = shut ? under.reduce((sum, path) => sum + waits(path), 0) : 0
    return (
      <section key={one.path} className="group">
        <h2>
          {under.length > 0 ? (
            <button
              type="button"
              className={`group-name${news > 0 ? ' unread' : ''}`}
              aria-expanded={!shut}
              data-here={(shut && active !== null && under.includes(active)) || undefined}
              title={one.path || undefined}
              onClick={() => fold(here, [one.path], !shut)}
            >
              <span className="name">{one.label || 'Channels'}</span>
              {shut ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
          ) : (
            <span className="group-name">
              <span className="name">{one.label || 'Channels'}</span>
            </span>
          )}
          {shut &&
            (news > 0 ? (
              <span className="badge" title={`${news} unread in your inbox`}>
                {news}
              </span>
            ) : (
              <span className="count">{under.length}</span>
            ))}
          {one.path === '' && (
            <button className="tool" title="New channel" onClick={() => setAdding(true)}>
              <Plus size={12} />
            </button>
          )}
        </h2>
        {/* A channel is listed where it was made: the groups you folded over it open for it. */}
        {one.path === '' && adding && <NewChannel onDone={() => setAdding(false)} onMade={(path) => fold(here, groupsOver(groupOf(path)), false)} />}
        {!shut && one.channels.map(row)}
        {!shut && one.groups.map(group)}
      </section>
    )
  }
  return (
    <div className="sidebar-col">
      <div className="brand">
        <span className="which" title={state.discovery?.url}>
          <span className="name">{where.name}</span>
          {where.at && <span className="at">{where.at}</span>}
        </span>
        <span className="brand-tools">
          <button className="tool" title={`Go to a channel (${JUMP_KEYS})`} onClick={onJump}>
            <Search size={14} strokeWidth={1.75} />
          </button>
          <button className="tool" title="Hide the sidebar" onClick={onCollapse}>
            <PanelLeftClose size={15} strokeWidth={1.75} />
          </button>
        </span>
      </div>
      <div className="sidebar-scroll">
        {pages.map((page) => (
          <Link key={page.path} to={page.path} className="item view" current={current.view === 'page' && current.page.path === page.path}>
            {page.icon}
            <span className="name">{page.name}</span>
          </Link>
        ))}
        <Link to={inboxAt(pages)} className={`item view${unread.total > 0 ? ' unread' : ''}`} current={current.view === 'inbox'}>
          <Inbox size={14} />
          <span className="name">Inbox</span>
          {unread.total > 0 && (
            <span className="badge" title={`${unread.total} unread`}>
              {unread.total}
            </span>
          )}
        </Link>
        <Link to="/activity" className="item view" current={current.view === 'activity'}>
          <Activity size={14} />
          <span className="name">Activity</span>
        </Link>
        <Link to="/tasks" className="item view" current={current.view === 'tasks'}>
          <ListTodo size={14} />
          <span className="name">Tasks</span>
          {tasks !== null && tasks > 0 && <span className="count">{tasks}</span>}
        </Link>
        {groups.map(group)}
      </div>
      <div className="sidebar-foot">
        <Link to="/settings/access" className="item settings" current={current.view === 'settings'}>
          <Settings size={14} />
          <span>Settings</span>
        </Link>
        <ProfileMenu me={state.me!} />
      </div>
    </div>
  )
}

/** A channel, made before anything posts to it. Private closes it to everyone but you. */
function NewChannel({ onDone, onMade }: { onDone: () => void; onMade: (path: string) => void }) {
  const [closed, setClosed] = useState(false)
  return (
    <form
      className="new-channel"
      onSubmit={(event) => {
        event.preventDefault()
        const path = new FormData(event.currentTarget).get('path')?.toString().trim().replace(/^#/, '')
        if (!path) return onDone()
        void board.createChannel(path, closed ? { private: true } : {}).then((made) => made && (onMade(path), navigate(`/c/${path}`)))
        onDone()
      }}
      onKeyDown={(event) => event.key === 'Escape' && onDone()}
      onBlur={(event) => !event.currentTarget.contains(event.relatedTarget) && onDone()}
    >
      <input name="path" autoFocus placeholder="Name, e.g. incidents" pattern="[a-z0-9][a-z0-9_\-]*(/[a-z0-9][a-z0-9_\-]*)*" title="Lowercase letters, numbers, - and _, with / between parts" spellCheck={false} />
      <button
        type="button"
        className={`tool${closed ? ' on' : ''}`}
        aria-pressed={closed}
        title={closed ? 'Private: only you get in' : 'Make it private'}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setClosed(!closed)}
      >
        <Lock size={12} />
      </button>
    </form>
  )
}

const AGENTS = ['claude', 'codex', 'grok']

/** The profile `name`, with the avatar you last gave it. */
function remembered(name: string): board.Profile {
  const avatar = board.avatarOf(name)
  return avatar ? { name, avatar } : { name }
}

/** Who you post as: yourself, one of your agents' profiles, or any profile you name, with the avatar you give it. */
function ProfileMenu({ me }: { me: Me }) {
  // The profile you're naming or changing, as it starts out; null while the menu shows.
  const [editing, setEditing] = useState<board.Profile | null>(null)
  const person = me.via?.name ?? me.handle
  const choose = (name: string | null) => void board.setProfile(name === null ? null : remembered(name))
  if (editing)
    return (
      <form
        className="whoami naming"
        onSubmit={(event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          const name = form.get('profile')?.toString().trim()
          const avatar = form.get('avatar')?.toString().trim()
          if (name) void board.setProfile({ name, ...(avatar ? { avatar } : {}) })
          setEditing(null)
        }}
        onKeyDown={(event) => event.key === 'Escape' && setEditing(null)}
        // Leaving the form puts it away; moving between its fields doesn't.
        onBlur={(event) => !event.currentTarget.contains(event.relatedTarget) && setEditing(null)}
      >
        <input
          name="profile"
          autoFocus
          defaultValue={editing.name}
          placeholder="Profile name, e.g. reviewer"
          pattern="[A-Za-z][A-Za-z0-9\-]{0,31}"
          title="A letter, then up to 31 letters, numbers, and hyphens"
          required
        />
        <input
          name="avatar"
          type="url"
          defaultValue={editing.avatar ?? ''}
          placeholder="Avatar URL, https://… (optional)"
          // What the board takes: https, or http on this machine.
          pattern="https://.+|http://(localhost|127\.0\.0\.1)([:\/].*)?"
          title="An https URL (http only on localhost)"
        />
        {/* Safari and Firefox don't focus a button you click: without this, the field's blur closes the form before the click. */}
        <button type="submit" className="send small" onMouseDown={(event) => event.preventDefault()}>
          Post as this
        </button>
      </form>
    )
  const item = (label: string, profile: string | null) => (
    <MenuItem onClick={() => choose(profile)}>
      <span className="choice">
        {label}
        {me.profile === profile && <Check size={13} />}
      </span>
    </MenuItem>
  )
  return (
    <div className="whoami-wrap" title={me.actor}>
      <Menu
        className="whoami"
        title="Post as"
        trigger={
          <>
            <Avatar name={shownName(me)} url={me.avatar} size={24} />
            {/* As yourself, the row is your name. As a profile, it says so. */}
            <span className="as grow">{me.profile === null ? shownName(me) : `As ${shownName(me)}`}</span>
            <ChevronsUpDown size={13} />
          </>
        }
      >
        {!board.shared && item(`${person} (you)`, null)}
        {AGENTS.map((agent) => item(agent, agent))}
        {me.profile !== null && !AGENTS.includes(me.profile) && item(me.profile, me.profile)}
        <MenuSeparator />
        {me.profile !== null && (
          <MenuItem onClick={() => setEditing(remembered(me.profile!))}>
            {me.profile}'s name and avatar…
          </MenuItem>
        )}
        <MenuItem onClick={() => setEditing({ name: '' })}>Another profile…</MenuItem>
        {!board.shared && board.getProfile() !== undefined && <MenuItem onClick={() => void board.setProfile(undefined)}>As the page started</MenuItem>}
      </Menu>
    </div>
  )
}
