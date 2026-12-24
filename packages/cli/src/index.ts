// @foreman-ts/cli: the foreman CLI.
export const PACKAGE_NAME = '@foreman-ts/cli'
export { ApiError, ForemanApi, recordOf } from './api'
export type {
  ApiErrorObject,
  ApiRecord,
  ApiRelationship,
  Fetch,
  ForemanApiOptions,
  Ref,
} from './api'
export { CliError, CliExit, Context, DEFAULT_URL } from './io'
export type { CliIo, ServerSettings } from './io'
export { KINDS } from './kinds'
export type { Kind } from './kinds'
export { VERSION, createProgram, runCli } from './program'
export { applyConfig, checkConfig, defineConfig, loadConfig, sameAsRecord } from './apply'
export type { ApplyAction, ApplyChange, ForemanConfig } from './apply'
export type { Entry, ResourceWrite } from './entries'
export { DOVETAIL_PATH, DovetailError, DovetailLink, EVENT_TYPE, HEARTBEAT_MS } from './dovetail'
export type { DovetailLinkOptions, FeedOp, ToolResultBody } from './dovetail'
export { runChat } from './chat'
export type { ChatOptions } from './chat'
export { lineReader } from './lines'
export type { LineReader } from './lines'
export { devModuleOptions, echoTurn } from './dev'
export type { DevModuleOptions, DevOptions } from './dev'
export { bridgeTools } from './bridge'
export type {
  BridgeHandler,
  BridgeModule,
  BridgeOptions,
  BridgeTool,
  BridgeToolContext,
} from './bridge'
export type { CopyIo } from './copy'
export { WORKBENCH_PLUGIN_VERSION, workbenchPlugin } from './workbench'
export type { WorkbenchCommand, WorkbenchPlugin } from './workbench'
