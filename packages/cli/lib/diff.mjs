// The unified diff of `add --diff`: a plain line diff of the copy in the app against this version.
//
// This file is a part of the copy engine (lib/copy.mjs).

/** A file's text with LF endings and one final newline, so neither counts as a change. */
export const normalize = text => text.replace(/\r\n/g, '\n').replace(/\n*$/, '\n')

/** The lines of a text, with no empty last line. */
const linesOf = text => normalize(text).split('\n').slice(0, -1)

/** The length of the longest common tail of `a` from `i` and of `b` from `j`, for each pair. */
function lcsTable(a, b) {
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  return lcs
}

/** The next edit at line `i` of `a` and line `j` of `b`: ' ' (same), '-' (removed) or '+' (added). */
function nextEdit(a, b, lcs, [i, j]) {
  if (i < a.length && j < b.length && a[i] === b[j]) return ' '
  // Removals before additions, as diff(1) prints them.
  if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) return '-'
  return '+'
}

/** Every line as [' ' | '-' | '+', text, line in a, line in b]. */
function editScript(a, b) {
  const lcs = lcsTable(a, b)
  const lines = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    const op = nextEdit(a, b, lcs, [i, j])
    if (op === ' ') lines.push([op, a[i], i++, j++])
    else if (op === '-') lines.push([op, a[i], i++, j])
    else lines.push([op, b[j], i, j++])
  }
  return lines
}

/** The hunk that covers the changes from `changed[k]`, and the index of the next change. */
function hunkRange(changed, k, last) {
  const context = 3
  const start = Math.max(0, changed[k] - context)
  let end = changed[k]
  while (k < changed.length && changed[k] <= end + 2 * context) end = changed[k++]
  return { start, end: Math.min(last, end + context), next: k }
}

/** The text of one hunk: its header and its lines. */
function hunkText(hunk) {
  const aCount = hunk.filter(([op]) => op !== '+').length
  const bCount = hunk.filter(([op]) => op !== '-').length
  // An empty side starts at the line before it (`-0,0` for a new file), as diff(1) writes it.
  const aStart = hunk[0][2] + (aCount ? 1 : 0)
  const bStart = hunk[0][3] + (bCount ? 1 : 0)
  return (
    `@@ -${aStart},${aCount} +${bStart},${bCount} @@\n` +
    hunk.map(([op, text]) => `${op}${text}\n`).join('')
  )
}

/**
 * A unified diff of `yours` against `theirs`, with three lines of context, or '' when they are
 * the same. A plain LCS over lines: source files are a few hundred lines at most.
 */
export function unifiedDiff(name, yours, theirs, label = 'new') {
  if (normalize(yours) === normalize(theirs)) return ''
  const lines = editScript(yours === '' ? [] : linesOf(yours), linesOf(theirs))
  const changed = lines.flatMap(([op], k) => (op === ' ' ? [] : [k]))
  let out = `--- ${name} (yours)\n+++ ${name} (${label})\n`
  for (let k = 0; k < changed.length;) {
    const { start, end, next } = hunkRange(changed, k, lines.length - 1)
    out += hunkText(lines.slice(start, end + 1))
    k = next
  }
  return out
}
