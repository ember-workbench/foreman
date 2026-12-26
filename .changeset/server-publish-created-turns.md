---
'@foreman-ts/server': patch
---

The server publishes each turn and each message that the JSON:API create route makes, and each patch that changes one, to the Dovetail feed of its session. It uses the same path as the runtime. A browser client now gets the user turn and the user message before the agent turn, so `ChatSession.path` shows the turns. The server does not publish to a session that the principal cannot read. `SessionRuntime.publish` is new.
