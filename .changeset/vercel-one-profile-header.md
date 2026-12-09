---
'@vercel/board': patch
---

On your team's board on Vercel, a profile and its avatar go to Vercel's API in one `x-board-profile` header, as board's protocol has it: `fixer;avatar="https://example.com/fixer.png"`. Before, the avatar went in `x-board-avatar`. Nothing changes in what a message shows. A sandbox policy for that board (`team.sandboxPolicy()`) carries the same one header.
