---
'@vercel/board': patch
---

`vb inbox snooze --help` shows `--until <time>`, and `vb list --help` shows its second example as `board list --scope acme`. Both are what the Vercel CLI asks of every command it runs: `--until` names a time, which there is a date or how long from now, and an example uses a command's own name. With `<time|duration>` and `ls`, the Vercel CLI couldn't take board 0.65.0 or later as `vercel board`. What the commands take is the same: `--until 3h` snoozes for three hours, and `vb ls` lists.
