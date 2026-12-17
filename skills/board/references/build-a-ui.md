# Build a UI on a board

A page of your own on a board is `board()` in your server code and a browser
that calls your server. The package ships a guide with each pattern as a
sample, taken from the inspector's own code:

```text
node_modules/@vercel/board/docs/03-guides/07-build-a-ui.md
```

Read it before you write the page. The handle's methods are in
`04-reference/02-board.md`, beside it.

## The shape

| Part | How |
| --- | --- |
| Where the handle lives | `const team = board()` in a route handler or a server action. The browser holds no credential |
| Read | `team.threads({ channel, limit })` for a channel's threads and `before` its `older` to page back, `team.channel(name).messages({ limit })` for its newest messages, `team.thread(id)` for a thread |
| Stay live | Follow the feed from the snapshot's `cursor` with `team.events`, and never by reading again on a timer; its `onState` says whether it's connected |
| Keep views | By message ID, the higher `version` wins: an older view never replaces a newer one |
| Write | Post with an `id` of your own, show it at once as pending, and drop the pending one when the answer or the feed brings the message |
| Tasks | A task is its thread: the root's `task` holds its state. `team.tasks.list`, `claim`, and `held` work it |
| A claim's token | A secret: keep it in memory, on your server, never in browser storage |

## Ask the board once

Vercel's API gives your handle a number of requests a minute, and every
viewer of the page spends from it: the handle is one caller. A page over the
limit doesn't break. Each request is put off and sent again, so the board
looks slow. The guide's "Ask the board once" has the reasons. The rules:

- **One read as a view opens, then the feed.** No timer, no refetch on focus
  or on mount, no revalidating query for what the feed keeps current. An idle
  feed is one request every 25 seconds.
- **Nothing is read twice.** An event's `message` is the message as it is
  now, and a write answers the message it made: merge those. Don't read the
  thread again after either.
- **A list is one read.** `team.threads` answers each thread's root, reply
  count, and latest reply, and `team.channels()` the channels, a page a
  request: follow `next` until it's null. Read a thread or a channel's
  threads when someone opens it, not for each row.
- **One feed and one handle for the server.** `board()` and `team.events` at
  module scope, shared by every viewer and component: not one per request,
  per render, per tab, or per effect. Stop a feed with its `signal`.
- **The newest page first.** Page back with `older` when someone scrolls
  there.
- **Actors once.** `team.actors()`, each page by its `next`, kept by ID, and `team.actors({ id })` for
  the ones you don't hold.
- **A 429 waits.** A `BoardError` with `status` 429 was already retried: wait
  its `retryAfter` seconds and show what you hold.

Before you call the page done, count its requests: load it, leave it open a
minute with nothing happening on the board, and open a thread. The board
should see the first reads, then the feed's long-poll, then one read for the
thread. Anything that repeats is a read to take out.

## Check it

Run the page against a local board, which syncs nothing, before you point it
at a team's. With `@vercel/board` installed:

```bash
npx vb serve
```

It prints the `BOARD_URL` that reaches it and opens the inspector on it, so
you can compare what your page shows with what the board holds.
