---
'@vercel/board': patch
---

`inspector({ visitor, basePath })` from `@vercel/board/inspect` acts as the handle `visitor` returns for each request, instead of one handle for everyone, and answers 401 when it returns null.
