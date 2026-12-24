// The price table (ADR 0066): the list prices of known models, in US dollars for one million
// tokens. The turn runner uses it when the config of a LoopAgent has no `price`. A host with
// other prices (a proxy, a contract price, another provider) gives its own table or `price`.
import type { ModelPrice } from './budget'

/** Model prices by model id. */
export type PriceTable = Readonly<Record<string, ModelPrice>>

/**
 * The list prices of the Anthropic first-party API and of OpenAI, as known on 2026-12-04. A cache write is
 * the price of the 5-minute cache. Claude Haiku 5.5 has the price of a prompt of 100K tokens or
 * less. Hosted open models are in `HOSTED_MODEL_PRICES`. Other providers have no entry: give
 * their prices in your own table. Check the prices of
 * the provider before you bill a user with them.
 */
export const MODEL_PRICES: PriceTable = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  // OpenAI, Standard tier, from https://developers.openai.com/api/docs/pricing on 2026-12-04.
  // OpenAI has no cache write price: a write costs the input price. GPT-5.5 and GPT-5.4 have
  // the price of a context of 272K tokens or less (also GPT-6).
  'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.4 },
  'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1 },
  'gpt-6.1-terra': { input: 1, output: 5, cacheRead: 0.05 },
  'gpt-6-astra': { input: 10, output: 50, cacheRead: 1 },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.2 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01 },
  'gpt-5.6-sol': { input: 5, output: 30, cacheRead: 0.5 },
  'gpt-5.6-terra': { input: 2, output: 12, cacheRead: 0.2 },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cacheRead: 0.02 },
  'gpt-5.5': { input: 5, output: 30, cacheRead: 0.5 },
  'gpt-5.5-pro': { input: 30, output: 180 },
  'gpt-5.4': { input: 2.5, output: 15, cacheRead: 0.25 },
  'gpt-5.4-pro': { input: 30, output: 180 },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheRead: 0.075 },
  'gpt-5.4-nano': { input: 0.2, output: 1.25, cacheRead: 0.02 },
  'gpt-5.2': { input: 1.75, output: 14, cacheRead: 0.175 },
  'gpt-5.2-pro': { input: 21, output: 168 },
  'gpt-5.1': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005 },
  'gpt-5-pro': { input: 15, output: 120 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075 },
  'o3-pro': { input: 20, output: 80 },
  o3: { input: 2, output: 8, cacheRead: 0.5 },
  'text-embedding-3-small': { input: 0.02, output: 0 },
  'text-embedding-3-large': { input: 0.13, output: 0 },
  'text-embedding-ada-002': { input: 0.1, output: 0 },
}

/**
 * The prices of open models on hosts, one table for each host: the same model id (for example
 * `openai/gpt-oss-120b`) can have another price on each host. The turn runner uses the table
 * whose key is the name of the provider (`new OpenAIProvider({ name: 'groq', ... })`). A table
 * has only the models whose API id an official page of the host shows, on 2026-12-04:
 * - Groq: https://console.groq.com/docs/models (Llama models: "contact sales", no entry).
 * - Fireworks AI: the id from https://fireworks.ai/models/fireworks/gpt-oss-120b, the prices
 *   from https://fireworks.ai/pricing.
 * Together AI has no table: its price page gives model names, and its model list does not show
 * the ids of these models.
 */
export const HOSTED_MODEL_PRICES: Readonly<Record<string, PriceTable>> = {
  groq: {
    'openai/gpt-oss-120b': { input: 0.33, output: 0.71 },
    'openai/gpt-oss-20b': { input: 0.17, output: 0.36 },
  },
  fireworks: {
    'accounts/fireworks/models/gpt-oss-120b': { input: 0.15, output: 0.6, cacheRead: 0.015 },
  },
}

/** True when `key` is a full part of `model`: no letter or digit touches it. */
function containsPart(model: string, key: string): boolean {
  for (let at = model.indexOf(key); at !== -1; at = model.indexOf(key, at + 1)) {
    const before = model[at - 1]
    const after = model.slice(at + key.length)
    const startOk = before === undefined || !/[a-z0-9]/i.test(before)
    // A digit after `-` (not a date) or `.` is another version: `gpt-5.3` is not `gpt-5`.
    const endOk = after === '' || !/^[a-z0-9]|^-\d(?!\d{3})|^\.\d/i.test(after)
    if (startOk && endOk) return true
  }
  return false
}

/** The longest id of the table that is a part of the model id, or null. */
function longestPart(model: string, table: PriceTable): string | null {
  let best: string | null = null
  for (const key of Object.keys(table))
    if (containsPart(model, key) && (best === null || key.length > best.length)) best = key
  return best
}

/**
 * The price of a model: the entry of its id, or else of the longest id of the table that is a
 * part of it (`anthropic.claude-opus-5-5`, `claude-sonnet-4-6-20260101`). Null when no entry
 * matches.
 */
export function priceOf(model: string, table: PriceTable = MODEL_PRICES): ModelPrice | null {
  const exact = table[model]
  if (exact !== undefined) return exact
  const best = longestPart(model, table)
  return best === null ? null : (table[best] ?? null)
}
