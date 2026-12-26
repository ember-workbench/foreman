---
'@foreman-ts/cli': patch
---

`foreman dev` listens on localhost when you give no `--host`, as its help says.

The terminal chat takes `Y` and `N` for an approval, and goes on when an approval has an answer
already. `foreman bridge` tries again to join a session that the server refused. A command names the
server that does not answer and the format of a data file that is not valid, and it refuses an entry
file that reads itself.
