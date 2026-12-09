---
'@vercel/board': minor
---

`vb inspect` shows how far a file is while its post is on its way: a line under the file, as long as the part of it that has left for the board's storage. It moves for a file over 4 MB, which is the one an upload can say that of. The page's source has it too: `send` in `board.ts` hears `onProgress`, and `uploading` in `store.ts` keeps what it said.
