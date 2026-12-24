# Copy the source

Use the components from npm, or copy their source into your app and own it. `foreman add`
copies a component, as the `add` command of shadcn/ui does.

```bash
npx @foreman-ts/cli add chat
```

The CLI writes the Chat into `app/foreman/`. It also writes the parts that the Chat uses
(Thread, Turn, Composer, TurnBar, AgentPicker, SkillsPanel, ToolCall, Approval, Presence and
Markdown), the `ChatSession`, and each file that they import. A relative import in a copy finds
the other copies. Then the CLI installs the npm packages that the copies import, with the
package manager of your lockfile.

`npx @foreman-ts/cli list` shows the names. `--all` copies all the components.

Use `npx @foreman-ts/cli`, or `foreman` when the CLI is installed. Do not use `npx foreman`:
the npm package `foreman` is a different tool. `foreman add` and `foreman list` do not use a
server. They are not the registry commands `foreman <kind> add` and `foreman <kind> list` (see
[the CLI](../cli/index.md)).

## The components

| Name               | What you get                                                                |
| ------------------ | --------------------------------------------------------------------------- |
| `chat`             | The Chat and all its parts                                                  |
| `thread`, `turn`   | The thread and one turn, with tool calls, approvals and markdown            |
| `composer`         | The composer                                                                |
| `turn-bar`         | The turn bar                                                                |
| `agent-picker`     | The agent picker                                                            |
| `skills-panel`     | The skills panel                                                            |
| `tool-call`        | One tool call                                                               |
| `approval`         | One human step                                                              |
| `presence`         | The people in the session                                                   |
| `markdown`         | The markdown view                                                           |
| `voice-button`     | The voice button                                                            |
| `speech-indicator` | The speech indicator                                                        |
| `livery`           | The livery component                                                        |
| `launcher`         | The launcher, with its machine and its styles                               |
| `inspector`        | The inspector panel of `@foreman-ts/inspector`, in `app/foreman/inspector/` |
| `styles`           | The style sheet of the chat, `chat/chat.css`                                |

The servers, the providers, the agent adapters, the stores and the test support are not in the
list. They do not go into an Ember app as source. Install them from npm.

## What you get

- **The source of this version.** Each release of `@foreman-ts/cli` has the source of the
  components of the same release.
- **`foreman.json`.** The first `add` writes it: the folder of the copies, and a hash of each
  file that it wrote. Commit it with the copies.
- **TypeScript.** The copies are `.gts` and `.ts` files. Your app needs TypeScript and
  `@babel/plugin-transform-typescript`.
- **Your own `ChatSession`.** A copy of a chat part comes with `chat/session.ts`. Make the
  session from your copy. The connections `ForemanFeed` and `LocalConnection` stay in
  `@foreman-ts/ember`, and they work with your copy.
- **The same CSS classes.** The chat parts and the voice button use the classes of
  `chat/chat.css`. Run `npx @foreman-ts/cli add styles`, and import that file once, for example
  in `app/app.ts`. The copies also use Joinery: import its styles, as
  [Installation](installation.md) shows.
- **The same test selectors.** The copies keep the `data-test` attributes, so the harnesses of
  `@foreman-ts/test-support` find your copies. See [Testing](../testing/index.md).

A copy of the inspector imports the types of `@foreman-ts/ember` from npm. To use it with your
copy of the chat, change those imports to your copy.

## Update a copy

Run `add` again with the new version. The CLI updates each copy that you did not change. It
does not overwrite a copy that you changed: it asks, or it keeps your file and tells you.

```bash
npx @foreman-ts/cli@latest add chat --dry-run           # the files that change
npx @foreman-ts/cli@latest add chat --diff session.ts   # the change to one file
npx @foreman-ts/cli@latest add chat --overwrite         # use the new version
```

| Option          | What it does                                                       |
| --------------- | ------------------------------------------------------------------ |
| `--path <path>` | The folder of the copies. The default is `app/foreman`.            |
| `--cwd <cwd>`   | The folder of your app. The default is the current folder.         |
| `--yes`         | Do not ask. Files that you changed stay as they are.               |
| `--overwrite`   | Overwrite the files that exist.                                    |
| `--dry-run`     | Show the changes, and write nothing.                               |
| `--diff [file]` | Show the diffs: the first five changed files, or the named file.   |
| `--view [file]` | Show the files of this version: the first five, or the named file. |
