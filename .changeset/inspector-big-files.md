---
'@vercel/board': minor
---

`vb inspect` takes files up to 100 MB on a board that takes direct uploads, as Vercel's does: the composer no longer stops a file at 4 MB, and a bigger one goes from the page straight to the board's storage. On a board that takes none, the post stays with the board's answer, to send again or discard. For that, `vb inspect`'s page may connect to any https address (`connect-src 'self' https:`), where it could reach only its own proxy. The page's source in the package has the same composer, so a copy of it takes the same files.
