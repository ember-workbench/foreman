---
'@foreman-ts/cli': minor
---

Add `foreman add` and `foreman list`. They copy the source of the Ember components into your app, as the `add` command of shadcn/ui does: `npx @foreman-ts/cli add chat`. `list` shows the components: the parts of the chat, the voice components, the livery, the launcher, the inspector, and `styles` (the style sheet of the chat). `add` again updates a copy that you did not change, and `--dry-run`, `--diff` and `--view` show the changes first. These commands do not use a server. The registry commands stay `foreman <kind> add` and `foreman <kind> list`.
