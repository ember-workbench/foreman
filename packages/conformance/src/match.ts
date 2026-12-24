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

function placeholder(expected: string, actual: unknown, path: string, captures: Captures) {
  const fail = (what: string) => {
    throw new Mismatch(path, `expected ${what}, got ${show(actual)}`)
  }
  if (expected === '$any') return
  if (expected === '$string') return typeof actual === 'string' ? undefined : fail('a string')
  if (expected === '$number') return typeof actual === 'number' ? undefined : fail('a number')
  if (expected === '$digits')
    return typeof actual === 'string' && /^\d+$/.test(actual) ? undefined : fail('digits')
  if (expected === '$time')
    return typeof actual === 'string' && ISO_TIME.test(actual)
      ? undefined
      : fail('an ISO 8601 time')
  if (expected.startsWith('$prefix:')) {
    const prefix = expected.slice('$prefix:'.length)
    return typeof actual === 'string' && actual.startsWith(prefix)
      ? undefined
      : fail(`a value that starts with ${JSON.stringify(prefix)}`)
  }
  if (expected.startsWith('$capture:')) {
    if (typeof actual !== 'string' && typeof actual !== 'number') return fail('a value to capture')
    captures[expected.slice('$capture:'.length)] = actual
    return
  }
  throw new Mismatch(path, `unknown placeholder ${expected}`)
}

function check(expected: unknown, actual: unknown, path: string, captures: Captures): void {
  if (typeof expected === 'string') {
    if (expected.startsWith('$$')) expected = expected.slice(1)
    else if (expected.startsWith('$') && !expected.startsWith('${'))
      return placeholder(expected, actual, path, captures)
    else expected = interpolate(expected, captures)
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) throw new Mismatch(path, `expected a list, got ${show(actual)}`)
    if (actual.length !== expected.length)
      throw new Mismatch(path, `expected ${expected.length} items, got ${actual.length}`)
    expected.forEach((item, index) => check(item, actual[index], join(path, index), captures))
    return
  }
  if (isObject(expected)) {
    if (!isObject(actual)) throw new Mismatch(path, `expected an object, got ${show(actual)}`)
    for (const [key, item] of Object.entries(expected)) {
      const present = Object.hasOwn(actual, key)
      if (item === '$absent') {
        if (present) throw new Mismatch(join(path, key), 'must be absent')
        continue
      }
      if (!present) throw new Mismatch(join(path, key), 'is missing')
      check(item, actual[key], join(path, key), captures)
    }
    return
  }
  if (expected !== actual)
    throw new Mismatch(path, `expected ${show(expected)}, got ${show(actual)}`)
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
