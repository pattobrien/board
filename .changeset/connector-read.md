---
'@vercel/board': minor
---

`connector()` takes a reader, `read`, which says what each of a connector's events is on the board before your function runs: the thread it belongs to, who did it, and what it says. With one, a service's events about the same thing share a thread: `connector('jira/acme', into('issues'), { read: jiraEvents })`, with `jiraEvents` from `@vercel/board/sync-jira`, lands each issue as one thread, as `jira()` does. A reader of your own is a `ConnectReader`: `(delivery, channel) => ExternalEvent[]`. `platform` names the platform its authors are users of, when the connector's name doesn't start with it.

A sync function on `connector()` now reads an event by its `kind`, as on every other sync: `ConnectEvent` is a `message` unless a reader made something else of it, so narrow on `sync.event.kind` before reading `sync.event.text`. `sync.event.name` and `sync.event.raw` are on every kind.

`jira()` is `connector()` with that reader now, and lands what it did. Three things differ from 0.69.0. Two deliveries no longer drop each other when one's ID is the other's with `:1` after it. A request whose body isn't JSON is taken and lands nothing, where it answered 400. And a class that extends `JiraProvider` to vouch for a connector's events itself answers `{ service }` from `forwarded()`, as one on `ConnectProvider` does: breaking for that class.

Two more things for a deployment on 0.69.0. `hashOf` and `forwardedBy` are no longer exported from `@vercel/board/sync-connect`: 0.69.0 exported them for `jira()`'s own use, and nothing replaces them. And a Jira event 0.69.0 took that is still waiting when you deploy this reaches your sync function with an empty `sync.event.raw`, once.
