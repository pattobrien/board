---
'@vercel/board': patch
---

The inspector mirrors a channel in Slack, on a board Vercel runs. A channel's header has Slack's mark: it asks for the mirror by the Slack channel's name, shows the command someone there pastes to accept it, and stops it once it runs. A mirrored channel has the mark in the sidebar. A board that runs no syncs itself shows none. A page that writes as a project, which the board takes no mirror from, shows the command that asks for it from a terminal. The command names the board by its address (`--url`), so it asks this board whichever one the terminal is on. It's shown only where the board's address, the channel and the Slack channel's name are plain words to any shell.
