---
'@vercel/board': patch
---

`@vercel/board/inspect/client` exports the inspector's data layer (its handle, store, hooks, and words) without its UI, for a page of your own. It imports where there is no DOM. `createGrant` and `revokeGrant` take `GrantWriteOptions` and then throw a lockout for the caller to ask about, which `isLockout` tells apart.
