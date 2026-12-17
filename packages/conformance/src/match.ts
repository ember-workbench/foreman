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

/** What a simple placeholder accepts, and how the message names it. `$any` accepts all. */
const SIMPLE_PLACEHOLDERS: Record<string, { accepts: (actual: unknown) => boolean; what: string }> =
  {
    $any: { accepts: () => true, what: 'anything' },
    $string: { accepts: actual => typeof actual === 'string', what: 'a string' },
    $number: { accepts: actual => typeof actual === 'number', what: 'a number' },
    $digits: {
      accepts: actual => typeof actual === 'string' && /^\d+$/.test(actual),
      what: 'digits',
    },
    $time: {
      accepts: actual => typeof actual === 'string' && ISO_TIME.test(actual),
      what: 'an ISO 8601 time',
    },
  }

/** Where a check is: the path of the value, and the captures that the checks keep. */
interface Here {
  path: string
  captures: Captures
}

const below = (here: Here, key: string | number): Here => ({
  path: join(here.path, key),
  captures: here.captures,
})

const fail = (here: Here, what: string, actual: unknown): never => {
  throw new Mismatch(here.path, `expected ${what}, got ${show(actual)}`)
}

function matchPrefix(prefix: string, actual: unknown, here: Here) {
  if (typeof actual !== 'string' || !actual.startsWith(prefix))
    fail(here, `a value that starts with ${JSON.stringify(prefix)}`, actual)
}

function capture(name: string, actual: unknown, here: Here) {
  if (typeof actual !== 'string' && typeof actual !== 'number')
    fail(here, 'a value to capture', actual)
  here.captures[name] = actual as string | number
}

/** The placeholders with an argument: the tag, then the check of the argument. */
const ARGUMENT_PLACEHOLDERS: [string, (argument: string, actual: unknown, here: Here) => void][] = [
  ['$prefix:', matchPrefix],
  ['$capture:', capture],
]

function placeholder(expected: string, actual: unknown, here: Here) {
  if (Object.hasOwn(SIMPLE_PLACEHOLDERS, expected)) {
    const simple = SIMPLE_PLACEHOLDERS[expected]
    if (simple && !simple.accepts(actual)) fail(here, simple.what, actual)
    return
  }
  const tagged = ARGUMENT_PLACEHOLDERS.find(([tag]) => expected.startsWith(tag))
  if (!tagged) throw new Mismatch(here.path, `unknown placeholder ${expected}`)
  tagged[1](expected.slice(tagged[0].length), actual, here)
}

function checkList(expected: unknown[], actual: unknown, here: Here) {
  if (!Array.isArray(actual)) throw new Mismatch(here.path, `expected a list, got ${show(actual)}`)
  if (actual.length !== expected.length)
    throw new Mismatch(here.path, `expected ${expected.length} items, got ${actual.length}`)
  expected.forEach((item, index) => check(item, actual[index], below(here, index)))
}

function checkField(key: string, item: unknown, actual: Record<string, unknown>, here: Here) {
  const present = Object.hasOwn(actual, key)
  if (item === '$absent') {
    if (present) throw new Mismatch(join(here.path, key), 'must be absent')
    return
  }
  if (!present) throw new Mismatch(join(here.path, key), 'is missing')
  check(item, actual[key], below(here, key))
}

function checkObject(expected: Record<string, unknown>, actual: unknown, here: Here) {
  if (!isObject(actual)) throw new Mismatch(here.path, `expected an object, got ${show(actual)}`)
  for (const [key, item] of Object.entries(expected)) checkField(key, item, actual, here)
}

const isPlaceholder = (text: string) =>
  text.startsWith('$') && !text.startsWith('$$') && !text.startsWith('${')

const literalText = (text: string, captures: Captures) =>
  text.startsWith('$$') ? text.slice(1) : interpolate(text, captures)

function check(expected: unknown, actual: unknown, here: Here): void {
  if (typeof expected === 'string') {
    if (isPlaceholder(expected)) return placeholder(expected, actual, here)
    expected = literalText(expected, here.captures)
  }
  if (Array.isArray(expected)) return checkList(expected, actual, here)
  if (isObject(expected)) return checkObject(expected, actual, here)
  if (expected !== actual)
    throw new Mismatch(here.path, `expected ${show(expected)}, got ${show(actual)}`)
}

/**
 * Matches an answer against an expectation. The captures of earlier steps go in `captures`;
 * the result has them and the new ones.
 */
export function match(expected: unknown, actual: unknown, captures: Captures = {}): MatchResult {
  const next = { ...captures }
  try {
    check(expected, actual, { path: '', captures: next })
    return { ok: true, captures: next }
  } catch (error) {
    if (error instanceof Mismatch) return { ok: false, path: error.path, message: error.message }
    throw error
  }
}
