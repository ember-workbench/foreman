// The seam between the chat and the server (ADR 0031). A connection gives the session the
// events and the resources of the store feed, and sends the commands of the user. The
// Dovetail connection (dovetail.ts) is the real one. `FakeChatConnection` of
// @foreman-ts/test-support is the one of the tests and the stories.
import type { JsonValue, SessionSkills, TurnMode } from '@foreman-ts/protocol'

/** A file that the user attaches to a message. */
export interface ChatAttachment {
  name: string
  mediaType: string
  url: string
  /**
   * The bytes of the file. When it is set, the connection uploads them first (an `attachment`
   * resource and its content), and the message gets the URL of the server (ADR 0140).
   */
  file?: Blob
}

/** A command of the user. The connection sends it to the server. */
export type ChatCommand =
  /** A new user message. `parent` is the last turn of the visible path. */
  | {
      type: 'message'
      text: string
      parent: string | null
      agents: string[]
      /** The turn mode. With two agents or more, the server makes one turn for each agent. */
      mode?: TurnMode
      attachments: ChatAttachment[]
    }
  /** A new version of the user turn `turn`: a new branch at the parent of the turn. */
  | {
      type: 'edit'
      turn: string
      text: string
      parent: string | null
      agents: string[]
      mode?: TurnMode
    }
  /** A new answer of `agent` for the agent turn `turn`: a new branch at its parent. */
  | { type: 'regenerate'; turn: string; parent: string | null; agent: string }
  /** Stops the agents that hold the turn. `turn` is the agent turn that runs, if one runs. */
  | { type: 'stop'; turn?: string }
  /** The answer of a human-in-the-loop step. */
  | { type: 'answer'; approval: string; answer: JsonValue }
  /** A new turn mode for the session. */
  | { type: 'mode'; mode: TurnMode }
  /**
   * Turns the skill with the id `skill` on or off for the session. `skills` is the new value of
   * `session.skills`: the names that the session turns on and off (ADR 0141).
   */
  | { type: 'skill'; skill: string; enabled: boolean; skills: SessionSkills }
  /** The result of a tool that ran in this client (a `tool.result` event, ADR 0026). */
  | ({ type: 'tool-result'; toolCall: string } & (
      { ok: true; result: JsonValue } | { ok: false; error: { message: string } }
    ))

/** What a connection gives to the session. */
export interface ChatSink {
  /**
   * A session event as it arrived: JSON text or a value. The session checks it with
   * `parseEvent` (the trust boundary, ADR 0009) before it uses it.
   */
  event(raw: unknown): void
  /** A JSON:API resource of the store feed: a session, turn, message, tool call or approval. */
  resource(raw: unknown): void
  /** The connection opened (true) or closed (false). */
  online(open: boolean): void
}

/**
 * The refusal of a command whose message is in the session already: only the agent turn after it
 * failed, for example because the budget is spent. The chat does not send that message again.
 */
export class MessageKeptError extends Error {
  override readonly name = 'MessageKeptError'
}

/** The transport of one session. */
export interface ChatConnection {
  /** Starts to give events and resources to `sink`. Returns a function that stops it. */
  connect(sink: ChatSink): () => void
  /**
   * Sends a command. It rejects when the server refuses it, with a `MessageKeptError` when the
   * session has the message.
   */
  send(command: ChatCommand): Promise<void>
}
