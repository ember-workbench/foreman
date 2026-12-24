// A small glob matcher with no Node API, so that activation runs in the browser too
// (ADR 0022). It knows `**`, `*`, `?`, `{a,b}` and `[abc]` / `[!abc]`. A glob with no `/`
// matches the last part of the path, in any folder.

function escape(char: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(char) ? `\\${char}` : char
}

/** The regular expression for one part of a glob, and the index of the next part. */
interface Piece {
  out: string
  next: number
}

function translateStar(glob: string, i: number): Piece {
  if (glob.charAt(i + 1) !== '*') return { out: '[^/]*', next: i + 1 }
  const atStart = i === 0 || glob.charAt(i - 1) === '/'
  if (atStart && glob.charAt(i + 2) === '/') return { out: '(?:.*/)?', next: i + 3 }
  return { out: '.*', next: i + 2 }
}

function translateSet(glob: string, i: number): Piece {
  const end = glob.indexOf(']', i + 2)
  if (end === -1) return { out: '\\[', next: i + 1 }
  let set = glob.slice(i + 1, end)
  if (set.startsWith('!')) set = `^${set.slice(1)}`
  return { out: `[${set.replaceAll('\\', '\\\\')}]`, next: end + 1 }
}

function translateGroup(glob: string, i: number): Piece {
  const end = glob.indexOf('}', i)
  if (end === -1) return { out: '\\{', next: i + 1 }
  const options = glob.slice(i + 1, end).split(',')
  return { out: `(?:${options.map(translate).join('|')})`, next: end + 1 }
}

function translatePiece(glob: string, i: number): Piece {
  const char = glob.charAt(i)
  if (char === '*') return translateStar(glob, i)
  if (char === '?') return { out: '[^/]', next: i + 1 }
  if (char === '[') return translateSet(glob, i)
  if (char === '{') return translateGroup(glob, i)
  return { out: escape(char), next: i + 1 }
}

function translate(glob: string): string {
  let out = ''
  let i = 0
  while (i < glob.length) {
    const piece = translatePiece(glob, i)
    out += piece.out
    i = piece.next
  }
  return out
}

function clean(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '')
}

const cache = new Map<string, RegExp>()

/** Converts a glob to a regular expression that matches a whole relative path. */
export function globToRegExp(glob: string): RegExp {
  const cached = cache.get(glob)
  if (cached) return cached
  const pattern = clean(glob)
  const source = pattern.includes('/') ? translate(pattern) : `(?:.*/)?${translate(pattern)}`
  const regexp = new RegExp(`^${source}$`)
  cache.set(glob, regexp)
  return regexp
}

/** True when the relative path matches the glob. */
export function matchGlob(glob: string, path: string): boolean {
  return globToRegExp(glob).test(clean(path))
}
