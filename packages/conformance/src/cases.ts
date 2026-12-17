// The cases and the fixtures of the suite, and the structural check of a case. The Ruby and
// Python runners do the same check.
import { readFileSync, readdirSync } from 'node:fs'
import { AUTHS, METHODS, PARTS, SERVERS } from './types'
import type { ConformanceCase, Server } from './types'

/** The folder of the case files. */
export const CASES_DIR = new URL('../cases/', import.meta.url)

/** The cases that each server does not pass yet (ADR 0100). */
export const PENDING_FILE = new URL('../pending.json', import.meta.url)

/** The folder of the fixtures that every language checks: events and the matcher. */
export const FIXTURES_DIR = new URL('../fixtures/', import.meta.url)

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** True when `value` is one of the strings of `list`. */
const isOneOf = (list: readonly string[], value: unknown) =>
  typeof value === 'string' && list.includes(value)

function checkStrings(value: unknown, path: string): string[] {
  if (value === undefined) return []
  if (!isObject(value)) return [`${path} must be an object`]
  return Object.entries(value)
    .filter(([, item]) => typeof item !== 'string')
    .map(([key]) => `${path}.${key} must be a string`)
}

const isHttpStatus = (status: unknown) =>
  typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599

/** Each field of the request that is wrong: the check and the text of the problem. */
const REQUEST_CHECKS: [(request: Record<string, unknown>) => boolean, string][] = [
  [request => isOneOf(METHODS, request['method']), `.method must be one of ${METHODS.join(', ')}`],
  [
    request => typeof request['path'] === 'string' && request['path'].startsWith('/'),
    '.path must start with /',
  ],
  [
    request => request['auth'] === undefined || isOneOf(AUTHS, request['auth']),
    `.auth must be one of ${AUTHS.join(', ')}`,
  ],
]

function checkRequest(request: unknown, path: string): string[] {
  if (!isObject(request)) return [`${path}.request must be an object`]
  const wrong = REQUEST_CHECKS.filter(([accepts]) => !accepts(request)).map(
    ([, text]) => `${path}.request${text}`,
  )
  return [...wrong, ...checkStrings(request['headers'], `${path}.request.headers`)]
}

function checkExpect(expect: unknown, path: string): string[] {
  if (!isObject(expect)) return [`${path}.expect must be an object`]
  const status = isHttpStatus(expect['status'])
    ? []
    : [`${path}.expect.status must be an HTTP status`]
  return [...status, ...checkStrings(expect['headers'], `${path}.expect.headers`)]
}

function checkStep(step: unknown, path: string): string[] {
  if (!isObject(step)) return [`${path} must be an object`]
  const poll =
    step['poll'] === undefined || typeof step['poll'] === 'boolean'
      ? []
      : [`${path}.poll must be a boolean`]
  return [...checkRequest(step['request'], path), ...poll, ...checkExpect(step['expect'], path)]
}

function checkCovers(covers: unknown): string[] {
  if (!Array.isArray(covers) || covers.length === 0)
    return ['covers must be a list of protocol parts']
  return covers.flatMap((part, index) =>
    isOneOf(PARTS, part) ? [] : [`covers[${index}] must be one of ${PARTS.join(', ')}`],
  )
}

function checkSteps(steps: unknown): string[] {
  if (!Array.isArray(steps) || steps.length === 0)
    return ['steps must be a list of one or more steps']
  return steps.flatMap((step, index) => checkStep(step, `steps[${index}]`))
}

/** The problems of a case, as text. An empty list for a good case. */
export function checkCase(value: unknown): string[] {
  if (!isObject(value)) return ['the case must be an object']
  const id =
    typeof value['id'] === 'string' && ID.test(value['id']) ? [] : ['id must be a lower-case name']
  const title = typeof value['title'] === 'string' ? [] : ['title must be a string']
  return [...id, ...title, ...checkCovers(value['covers']), ...checkSteps(value['steps'])]
}

/** Each case of `dir` (the cases of the suite by default), sorted by id. */
export function loadAllCases(dir: URL = CASES_DIR): ConformanceCase[] {
  const cases = readdirSync(dir)
    .filter(file => file.endsWith('.json'))
    .map(file => {
      const value = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as unknown
      const problems = checkCase(value)
      if (problems.length > 0) throw new Error(`conformance: ${file}: ${problems.join('; ')}`)
      return value as ConformanceCase
    })
  return cases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** The ids of the cases that each server does not pass yet (`pending.json`, ADR 0100). */
export function loadPending(): Record<Server, string[]> {
  const value = JSON.parse(readFileSync(PENDING_FILE, 'utf8')) as Partial<Record<Server, string[]>>
  return Object.fromEntries(SERVERS.map(server => [server, value[server] ?? []])) as Record<
    Server,
    string[]
  >
}

/** The cases of `dir` that `server` passes: each case that is not in its pending list. */
export function casesFor(server: Server, dir: URL = CASES_DIR): ConformanceCase[] {
  const pending = loadPending()[server]
  return loadAllCases(dir).filter(c => !pending.includes(c.id))
}

/** The cases of `dir` that no server has in its pending list. */
export function loadCases(dir: URL = CASES_DIR): ConformanceCase[] {
  const pending = new Set(Object.values(loadPending()).flat())
  return loadAllCases(dir).filter(c => !pending.has(c.id))
}

/**
 * A fixture of `fixtures/`: `events`, `matcher`, or `events-next` (the events that the Ruby and
 * Python readers do not know yet, ADR 0100).
 */
export function loadFixture(name: 'events' | 'events-next' | 'matcher'): unknown {
  return JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES_DIR), 'utf8')) as unknown
}
