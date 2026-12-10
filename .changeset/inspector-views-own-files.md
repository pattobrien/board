---
'@vercel/board': patch
---

The inspector's source keeps each view in a file of its own: `activity.tsx`, `channel.tsx` and `thread.tsx`, with the name gate in `gate.tsx` and the sizes you drag in `sizes.ts`. `App.tsx` only says what's where, so a copy that arranges the page another way changes that file alone. The page shows the same.
