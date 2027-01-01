// The matcher of the expectations. The Ruby and Python runners have the same rules, and
// `fixtures/matcher.json` checks all three.
//
// - An object matches when each field of the expectation matches. The answer can have more.
// - A list matches when it has the same length and each item matches.
// - Other values must be equal.
// - Placeholders: `$any`, `$string`, `$number`, `$digits`, `$time`, `$prefix:<text>`,
//   `$absent` (the field must not be there) and `$capture:<name>` (any string or number, kept
//   for later steps). `${name}` in a string is the captured value. `$$` is a literal `$`.

export type Captures = Record<string, string | number>

export type MatchResult =
  { ok: true; captures: Captures } | { ok: false; path: string; message: string }

class Mismatch extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(message)
  }
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

const join = (path: string, key: string | number) =>
  typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key

const show = (value: unknown) => (value === undefined ? 'nothing' : JSON.stringify(value))

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Puts the captured values into each `${name}` of a string, or of the strings of a value. */
export function interpolate<T>(value: T, captures: Captures): T
export function interpolate(value: unknown, captures: Captures): unknown {
  if (typeof value === 'string')
    return value.replace(/\$\{([\w-]+)\}/g, (_, name: string) => {
      if (!Object.hasOwn(captures, name)) throw new Error(`conformance: no capture ${name}`)
      return String(captures[name])
    })
  if (Array.isArray(value)) return value.map(item => interpolate(item, captures))
  if (isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolate(item, captures)]),
    )
  return value
}

/** The placeholders with no argument: what each one accepts, and its name in the message. */
const SIMPLE_PLACEHOLDERS = new Map<string, [(actual: unknown) => boolean, string]>([
  ['$any', [() => true, 'anything']],
  ['$string', [actual => typeof actual === 'string', 'a string']],
  ['$number', [actual => typeof actual === 'number', 'a number']],
  ['$digits', [actual => typeof actual === 'string' && /^\d+$/.test(actual), 'digits']],
  ['$time', [actual => typeof actual === 'string' && ISO_TIME.test(actual), 'an ISO 8601 time']],
])

function checkPrefix(prefix: string, actual: unknown, path: string) {
  if (typeof actual !== 'string' || !actual.startsWith(prefix))
    throw new Mismatch(
      path,
      `expected a value that starts with ${JSON.stringify(prefix)}, got ${show(actual)}`,
    )
}

function capture(name: string, actual: unknown, path: string, captures: Captures) {
  if (typeof actual !== 'string' && typeof actual !== 'number')
    throw new Mismatch(path, `expected a value to capture, got ${show(actual)}`)
  captures[name] = actual
}

const isPlaceholder = (expected: unknown): expected is string =>
  typeof expected === 'string' && /^\$(?![${])/.test(expected)

function checkPlaceholder(expected: string, actual: unknown, path: string, captures: Captures) {
  const simple = SIMPLE_PLACEHOLDERS.get(expected)
  if (simple) {
    const [accepts, what] = simple
    if (!accepts(actual)) throw new Mismatch(path, `expected ${what}, got ${show(actual)}`)
  } else if (expected.startsWith('$prefix:'))
    checkPrefix(expected.slice('$prefix:'.length), actual, path)
  else if (expected.startsWith('$capture:'))
    capture(expected.slice('$capture:'.length), actual, path, captures)
  else throw new Mismatch(path, `unknown placeholder ${expected}`)
}

/** Checks a string that is not a placeholder, a number, a boolean or null. */
function checkPlain(expected: unknown, actual: unknown, path: string, captures: Captures) {
  let plain = expected
  if (typeof expected === 'string')
    plain = expected.startsWith('$$') ? expected.slice(1) : interpolate(expected, captures)
  if (plain !== actual) throw new Mismatch(path, `expected ${show(plain)}, got ${show(actual)}`)
}

/** Checks that `actual` is a list with the length of `expected`. It does not check the items. */
function checkLength(
  expected: readonly unknown[],
  actual: unknown,
  path: string,
): asserts actual is unknown[] {
  if (!Array.isArray(actual)) throw new Mismatch(path, `expected a list, got ${show(actual)}`)
  if (actual.length !== expected.length)
    throw new Mismatch(path, `expected ${expected.length} items, got ${actual.length}`)
}

/** Checks that a field is there, or is absent. True when its value needs a check too. */
function checkPresence(item: unknown, present: boolean, path: string): boolean {
  if (item === '$absent') {
    if (present) throw new Mismatch(path, 'must be absent')
    return false
  }
  if (!present) throw new Mismatch(path, 'is missing')
  return true
}

/**
 * Checks a value and all that is in it. Only this function calls itself: a helper between two
 * levels uses more of the stack, and then a deep value fails (tests/match.test.ts).
 */
function check(expected: unknown, actual: unknown, path: string, captures: Captures): void {
  if (isPlaceholder(expected)) checkPlaceholder(expected, actual, path, captures)
  else if (Array.isArray(expected)) {
    checkLength(expected, actual, path)
    expected.forEach((item, index) => check(item, actual[index], join(path, index), captures))
  } else if (isObject(expected)) {
    if (!isObject(actual)) throw new Mismatch(path, `expected an object, got ${show(actual)}`)
    for (const [key, item] of Object.entries(expected))
      if (checkPresence(item, Object.hasOwn(actual, key), join(path, key)))
        check(item, actual[key], join(path, key), captures)
  } else checkPlain(expected, actual, path, captures)
}

/**
 * Matches an answer against an expectation. The captures of earlier steps go in `captures`;
 * the result has them and the new ones.
 */
export function match(expected: unknown, actual: unknown, captures: Captures = {}): MatchResult {
  const next = { ...captures }
  try {
    check(expected, actual, '', next)
    return { ok: true, captures: next }
  } catch (error) {
    if (error instanceof Mismatch) return { ok: false, path: error.path, message: error.message }
    throw error
  }
}
