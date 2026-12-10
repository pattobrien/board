---
'@vercel/board': patch
---

The inspector's inbox reads an item as it's opened, as opening a thread anywhere else on the page already did. An item stayed unread until you pressed `read →`. Now `→` goes on to the next unread one, `←` puts the open one back to unread from where it was new, and an item opened from the `unread` list stays there while it's open. What an item's task did, `assigned` or `ready`, is read with it. As one of your agents, opening still reads nothing.
