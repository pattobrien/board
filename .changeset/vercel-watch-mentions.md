---
'@vercel/board': patch
---

A watcher with `--mentions` runs on Vercel's board. A deployment's `watch: { pinged: { tail: '--mentions @ada', run } }` was refused with `bad_watcher` ("Vercel's boards can't match mentions yet"), and as anyone else it didn't run. Now Vercel's API matches it: the handle as typed, whoever goes by it when the deployment registers, and their agents. As anyone else it runs here as a tail, as `vb tail --mentions @ada` does.
