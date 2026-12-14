---
'@vercel/board': minor
---

`@vercel/board/backend-http` (`http()`) is exported again, with its types (`HttpBackend`, `HttpOptions`). `board()` still uses it inside, for the board at `BOARD_URL` when it's set.

`board({ backend: http(url, { fetch }) })` uses the board at `url` as whoever `fetch`'s credentials say, so a server in front of a board makes a handle per request, with its caller's credential in `fetch`.
