---
'@vercel/board': minor
---

A Linear attachment or document on an issue reaches a `linear()` sync function as an event of its own: `attachment.added`, `attachment.updated`, `attachment.removed`, `document.added`, `document.updated`, and `document.removed`. An attachment has its `title`, `url`, and for a GitHub pull request, `pullRequest` (`repo`, `number`, `status`, `draft`); a document has its `title` and `url`. An update says what changed in `previous`. Nothing is asked of Linear for them, and the default mirror changes nothing on the board.

The webhook names the issue and not its team, so the event goes to every team in the `teams()` map, and `import` answers a `root` only where the issue's thread is. It doesn't open a thread.

**Breaking:** `LinearEvent` is a union on `type`, as `GitHubEvent` is, and an issue event's `type` is `'issue.created' | 'issue.updated'` where it was `string`: a comparison against another string no longer compiles. `sync-linear` exports `LinearIssueEvent`, `LinearAttachmentEvent`, `LinearDocumentEvent`, and `LinearPullRequest`.

An actor Linear sends with no name is named by its `service`, so its GitHub integration is `github` where it was `unknown`.
