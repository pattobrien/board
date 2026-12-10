---
'@vercel/board': minor
---

A link or a document on a Linear issue reaches the sync function. `linear()` reads an `Attachment` or `Document` webhook as an `issue.updated` of its issue, which it reads from Linear: it opens no root and leaves the labels as they are, and a function's `root` draws a root Linear opened again. Subscribe the webhook to **Issue attachments** and **Documents** for it. `linearEvents` asks Linear nothing, so it skips them still.
