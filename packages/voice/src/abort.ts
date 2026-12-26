/**
 * Calls `stop` when the signal aborts. A signal that aborted before gives no `abort` event, so
 * this calls `stop` at once for it.
 */
export function onAbort(signal: AbortSignal | undefined, stop: () => void): void {
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })
}
