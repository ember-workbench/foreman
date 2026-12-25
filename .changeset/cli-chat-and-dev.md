---
'@foreman-ts/cli': patch
---

`foreman dev` listens only on localhost, as its help says.

The terminal chat takes `Y` and `N` for an approval, goes on when an approval has an answer already,
and joins a session again when the server refused the bridge. A command names the server that does
not answer and the format of a data file that is not valid, and it refuses an entry file that reads
itself.
