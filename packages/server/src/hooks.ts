// The hooks of the registry (ADR 0008): a hook names a session event, and the server sends each
// matching event to the URL of the hook as a signed POST (ADR 0029).
import type { JsonValue, SessionEvent } from '@foreman-ts/protocol'
import type { RecordOf, Registry } from '@foreman-ts/registry'
import { callConfiguredWebhook } from './webhook'
import type { WebhookSettings } from './webhook'
import type { Vault } from './vault'

/**
 * True when the `event` of a hook names a session event: its type (`machine`), its type and
 * kind (`notification.run-done`), or `*` for each event.
 */
export function hookMatches(pattern: string, event: SessionEvent): boolean {
  if (pattern === '*' || pattern === event.type) return true
  return event.type === 'notification' && pattern === `notification.${event.kind}`
}

export interface HookOptions {
  registry: Registry
  webhooks?: WebhookSettings
  vault?: Vault
  onError?(error: unknown): void
}

/** Sends a session event to each enabled hook that names it. Errors go to `onError`. */
export async function dispatchHooks(options: HookOptions, event: SessionEvent): Promise<void> {
  if (options.webhooks === undefined) return
  let hooks: RecordOf<'hook'>[]
  try {
    hooks = await options.registry.list('hook')
  } catch (error) {
    options.onError?.(error)
    return
  }
  // parseEvent made the event, so it is JSON data.
  const json: JsonValue = JSON.parse(JSON.stringify(event))
  for (const hook of hooks) {
    if (!hook.attributes.enabled || !hookMatches(hook.attributes.event, event)) continue
    try {
      await callConfiguredWebhook(options.webhooks, options.vault, hook.attributes.url, {
        hook: hook.attributes.name,
        event: json,
      })
    } catch (error) {
      options.onError?.(error)
    }
  }
}
