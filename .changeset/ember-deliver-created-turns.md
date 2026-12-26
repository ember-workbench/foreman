---
'@foreman-ts/ember': patch
---

`ForemanConnection` gives the document of each successful create to the chat session, so a new turn shows with no wait for the feed. A resource that also comes on the feed changes the same turn, and does not make a second turn. When the feed gives a resource first, the answer of the create does not change it back to an old state. `ForemanFeed.deliver` is new.
