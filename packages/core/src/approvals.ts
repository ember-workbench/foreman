// The approval policy of a tool (ADR 0009): auto, ask or deny, with argument rules. The turn
// runner reads the decision and sends the first event of the tool-call machine: `run` (auto),
// `requestApproval` (ask) or `deny` (deny).
import type { APPROVAL_POLICIES, JsonObject, JsonValue } from '@foreman-ts/protocol'

export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number]

/**
 * A rule on one argument. `argument` is a path with dots (`options.force`). The rule matches
 * when each test that it has passes: `equals` (the same JSON), `oneOf` (the same JSON as one
 * value of the list), `pattern` (a regular expression on a string) or `prefix` (a string start).
 */
export interface ArgumentRule {
  argument: string
  equals?: JsonValue
  oneOf?: JsonValue[]
  pattern?: string
  prefix?: string
  policy: ApprovalPolicy
}

/** The approval of a tool: a default policy and the rules that change it. */
export interface ToolApproval {
  policy: ApprovalPolicy
  rules?: ArgumentRule[]
}

/** The policy for one call, and the index of the rule that chose it (no index: the default). */
export interface ApprovalDecision {
  policy: ApprovalPolicy
  rule?: number
}

const STRICTNESS: Record<ApprovalPolicy, number> = { auto: 0, ask: 1, deny: 2 }

function valueAt(args: JsonObject, path: string): JsonValue | undefined {
  let value: JsonValue | undefined = args
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    value = Object.hasOwn(value, key) ? value[key] : undefined
  }
  return value
}

/** The JSON of a value with the keys of each object in order. */
const ordered = (value: JsonValue): string =>
  JSON.stringify(value, (_key, item: JsonValue) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  )

/** True for the same JSON. The model chooses the order of the keys, so the order is not a part. */
const same = (a: JsonValue, b: JsonValue) => ordered(a) === ordered(b)

/** The tests of a rule for a value. A test that the rule does not set passes. */
const RULE_TESTS: ((rule: ArgumentRule, value: JsonValue) => boolean)[] = [
  (rule, value) => rule.equals === undefined || same(rule.equals, value),
  (rule, value) => rule.oneOf === undefined || rule.oneOf.some(item => same(item, value)),
  (rule, value) =>
    rule.pattern === undefined ||
    (typeof value === 'string' && new RegExp(rule.pattern).test(value)),
  (rule, value) =>
    rule.prefix === undefined || (typeof value === 'string' && value.startsWith(rule.prefix)),
]

function matches(rule: ArgumentRule, args: JsonObject): boolean {
  const value = valueAt(args, rule.argument)
  return value !== undefined && RULE_TESTS.every(test => test(rule, value))
}

/** The first of the strictest rules that match, or null when no rule matches. */
function strictestRule(rules: ArgumentRule[], args: JsonObject): ApprovalDecision | null {
  let decision: ApprovalDecision | null = null
  for (const [index, rule] of rules.entries()) {
    if (!matches(rule, args)) continue
    if (!decision || STRICTNESS[rule.policy] > STRICTNESS[decision.policy])
      decision = { policy: rule.policy, rule: index }
  }
  return decision
}

/**
 * Chooses the policy for one call. When rules match, the strictest of them wins (deny, then
 * ask, then auto). When no rule matches, the default policy applies. A tool with no approval
 * is `auto`.
 */
export function decideApproval(
  approval: ToolApproval | ApprovalPolicy | undefined,
  args: JsonObject,
): ApprovalDecision {
  if (approval === undefined) return { policy: 'auto' }
  if (typeof approval === 'string') return { policy: approval }
  return strictestRule(approval.rules ?? [], args) ?? { policy: approval.policy }
}
