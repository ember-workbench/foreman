// The chat components of @foreman-ts/ember (M4).
import './chat.css'

export { default as AgentPicker } from './agent-picker.gts'
export type { AgentPickerSignature } from './agent-picker.gts'
export { default as Approval } from './approval.gts'
export { default as Chat } from './chat.gts'
export type { ChatParts, ChatSignature } from './chat.gts'
export { default as Composer } from './composer.gts'
export type { ComposerSignature, ComposerState } from './composer.gts'
export { default as Presence } from './presence.gts'
export type { PresenceSignature } from './presence.gts'
export { default as TurnBar } from './turn-bar.gts'
export type { TurnBarSignature } from './turn-bar.gts'
export type { ApprovalSignature } from './approval.gts'
export { default as SkillsPanel } from './skills-panel.gts'
export type { SkillsPanelSignature } from './skills-panel.gts'
export { default as Thread } from './thread.gts'
export type { ThreadSignature } from './thread.gts'
export { default as ToolCall } from './tool-call.gts'
export type { ToolCallSignature } from './tool-call.gts'
export { default as Turn } from './turn.gts'
export type { TurnSignature } from './turn.gts'
export { default as Markdown } from './markdown.gts'
export type { MarkdownSignature } from './markdown.gts'

export { ChatApproval, ChatMessage, ChatSession, ChatToolCall, ChatTurn } from './session.ts'
export type {
  ChatAgent,
  ChatNotice,
  ChatPersona,
  ChatSessionOptions,
  ChatSkill,
  ChatUser,
  ClientTool,
} from './session.ts'
export { MessageKeptError } from './connection.ts'
export type { ChatAttachment, ChatCommand, ChatConnection, ChatSink } from './connection.ts'
export {
  ApprovalMachine,
  ApprovalStates,
  ComposerMachine,
  ComposerStates,
  OutboxMachine,
  OutboxStates,
} from './machines.ts'
export type { QueuedMessage } from './machines.ts'
export { MODE_LABELS, agentsFor } from './modes.ts'
export { branchOf, visiblePath } from './tree.ts'
export type { Branch, TreeNode } from './tree.ts'
export { formatCost, formatJson, formatTokens } from './format.ts'
export { formSpec, formAnswers, toSpec } from './spec.ts'
export { ForemanFeed } from './dovetail.ts'
export type {
  FeedDocument,
  FeedOp,
  FeedSink,
  ForemanConnectionOptions,
  SyncClientLike,
  SyncStateLike,
} from './dovetail.ts'
export { CHAT_RESOURCE_TYPES, foremanSchemas } from './resources.ts'
export type { ChatResourceType, PartialSchema } from './resources.ts'
export { schemaFields } from './schema-fields.ts'
export type { ResourceDefinition, SchemaField } from './schema-fields.ts'
export { LocalConnection } from './local-connection.ts'
export type { LocalConnectionOptions } from './local-connection.ts'
