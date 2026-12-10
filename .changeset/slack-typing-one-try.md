---
'@vercel/board': patch
---

A typing status gets one try in Slack. With a Vercel Connect connector (`slack('slack/acme', …)`), `typing` made up to four calls when Slack said to wait, each after the wait Slack asked for, and answered the Slack thread as one that took the status even when Slack refused it. Now it is one call, five seconds at most, and a thread Slack refused or rate-limited is left out of what `typing` answers. With an adapter of your own, typing still goes through the adapter's client.
