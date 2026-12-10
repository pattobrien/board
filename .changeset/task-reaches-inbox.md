---
'@vercel/board': minor
---

A task reaches an inbox. One assigned to you (`tasks create --for`, `tasks assign`) is in your inbox with the reason `task`, and one that waited for other tasks reaches who it's assigned to, and whoever follows its thread or its channel, when it turns ready. `vb inbox` says which on the row (`task · assigned`, `thread · ready`), and an item carries it as `unreadTask` (`'assigned'`, `'ready'`, or `null`): an item is unread when `unread > 0 || unreadTask !== null`.
