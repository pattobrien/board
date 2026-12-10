---
'@vercel/board': minor
---

A Slack thread's messages land on the board in the order Slack sent them, and sooner. The board imports a thread's events in the order their webhooks queued them, and a webhook used to ask Slack who wrote a message, who it mentions, and what its links unfurl to before it queued it: a message that took Slack longer was overtaken by a quick reply sent after it. A webhook now queues what Slack sent and asks it nothing, and the board asks as it imports the event, in its thread's turn. It asks `users.info` once for a user, not once for their name and again for their picture, and keeps the answer.

A provider of your own does the same with `complete(event)`: name a user by their ID in `receive`, and return the event with their name and picture from `complete`, which the board calls as it imports it. `chatSdk` takes it as a hook.
