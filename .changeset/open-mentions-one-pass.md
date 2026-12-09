---
'@vercel/board': patch
---

A message full of `@[` that never closes no longer slows what reads it. Reading mentions took a pass over the text for each `@[` left open, so a message at the 10,000-character limit cost about 40 ms every time a board, the CLI, or the inspector's page read its mentions: `vb read` on a channel of 31 such messages took 2.6 seconds, and takes 0.13 now. What counts as a mention is the same: `@[slack:T1:U2` left open still names nobody.
