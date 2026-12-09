---
'@vercel/board': minor
---

`team.upload(input, { signal, onProgress })` stops an upload and says how far it is. `signal` stops it: the call throws the signal's reason as soon as it fires, and nothing more is asked of the board or its storage. `onProgress({ loaded, total })` hears the upload's bytes: its last call has `loaded` at `total`, once the board has the file. In a browser it's also called while a file over 4 MB leaves for the board's storage, so a page can draw a line under a file. A smaller file, and any file outside a browser, is said once, when it's whole. On Vercel's board, a stopped upload stops its requests to Vercel's API and storage too.
