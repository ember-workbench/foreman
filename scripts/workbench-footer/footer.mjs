#!/usr/bin/env node
// The Ember Workbench header and footer: the same two parts on each Workbench site.
//
// The source is ember-workbench/footer/ in joegaudet.github.io. Each Workbench repo has a copy
// at scripts/workbench-footer/. Do not edit a copy: change the source, then update each repo.
//
//   node scripts/workbench-footer/footer.mjs             write the footers of the repo
//   node scripts/workbench-footer/footer.mjs --check     exit 1 when a footer is not current
//   node scripts/workbench-footer/footer.mjs --from DIR  copy the kit from DIR (or a URL), then write
//
// The settings of a repo are in workbench-footer.json at the repo root:
//
//   slug     the slug of the tool in family.json, or null for a site that is not on the bench
//   name     the name of a site that is not in family.json (a tool has its name there)
//   logo     the gem (default: the gem of the tool on the Workbench page)
//   hub      true only for the Workbench page itself
//   holders  more licence holders, after Joe Gaudet
//   links    [label, href] pairs; a relative href is relative to the site root
//   notice   HTML for the credits and the notices (for a port of other work); one <p>, so
//            join two paragraphs with <br>
//   indexFile  "index.html" to name the file of each relative folder link (for file://)
//   header   true to write the shared header too. An html page gets it between two markers (the
//            first time in the place of its <nav class="site-nav">); a gts target needs `header`,
//            the path of the header component
//   targets  where to write the footer:
//            { "type": "html", "root": "docs/site", "pages": ["index.html", "guide/index.html"] }
//            { "type": "gts", "file": "docs-app/app/components/workbench-footer.gts",
//              "base": "https://joegaudet.com/<slug>/", "css": "docs-app/app/styles/workbench-footer.css" }
//
// An html target gets the footer between two markers, a link to workbench-footer.css in the
// head, and a copy of footer.css at <root>/workbench-footer.css. A gts target gets a
// template-only component, and a copy of footer.css when it has `css`.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const KIT = ['family.json', 'footer.css', 'landing.css', 'guide.css', 'footer.mjs', 'card.mjs', 'README.md']
const SOURCE =
  'https://raw.githubusercontent.com/joegaudet/joegaudet.github.io/master/ember-workbench/footer/'
const START = '<!-- workbench-footer: written by scripts/workbench-footer/footer.mjs; do not edit -->'
const END = '<!-- /workbench-footer -->'
const HEAD_START = '<!-- workbench-header: written by scripts/workbench-footer/footer.mjs; do not edit -->'
const HEAD_END = '<!-- /workbench-header -->'
const CSS_LINK = 'workbench-footer.css'

// The sections of the Workbench page, in its order. Each tool in family.json has one `kind`.
export const KINDS = [
  ['library', 'Libraries'],
  ['app', 'Apps'],
  ['tooling', 'Tooling'],
]

// The links of a site, in this order. A site shows only the links that it has.
export const ORDER = [
  'Home',
  'Guide',
  'Docs',
  'Stories',
  'Live demo',
  'Demo',
  'Shells',
  'API',
  'Codegen',
  'GitHub',
  'npm',
  'llms.txt',
  'Migration guide',
  'Contributing',
  'Plan',
]

// The links of a site that the header has room for. GitHub and Search are always the last two.
export const HEADER = ['Guide', 'Docs', 'Stories', 'Live demo', 'Demo', 'GitHub']

const GLASS =
  '<svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="9.5" cy="9.5" r="6.5"/><path d="M14.5 14.5 20 20"/></svg>'

/**
 * The search control. command-palette/boot.js opens the palette on a click. With no script it is a
 * link to the search of the Workbench page, so it always goes somewhere.
 */
const searchControl = (family, where) =>
  `<a class="wb-search" data-workbench-search="${where}" href="${family.workbench.url}?q=" aria-label="${where === 'header' ? 'Search this site and the Workbench' : 'Search all the tools'}">${GLASS}<span class="wb-search-label">Search</span><span class="wb-search-key" aria-hidden="true"></span></a>`

const esc = text =>
  String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const absolute = href => /^(https?:|mailto:|#)/.test(href)

/** A link or a page path with no `index.html` and no `./`: `guide/index.html` → `guide/`. */
const normal = href => href.replace(/index\.html$/, '').replace(/^\.\//, '')

/**
 * The header HTML of one page: the Workbench, the tool, the links and the search. `up` and `page`
 * are those of renderFooter.
 */
export function renderHeader(config, family, { up = '', page = 'index.html' } = {}) {
  const tool = family.tools.find(t => t.slug === config.slug)
  if (config.slug && !tool) throw new Error(`no tool "${config.slug}" in family.json`)
  const name = tool?.name ?? config.name
  const file = href =>
    config.indexFile && (href === '' || href.endsWith('/')) ? `${href}${config.indexFile}` : href
  const at = href => (absolute(href) ? href : file(`${up}${href}`))
  const hub = family.workbench.url
  const here = absolute(up) || page === null ? null : normal(page)
  const links = config.hub
    ? (config.headerLinks ?? [])
    : [
        ['Tools', `${hub}#tools`],
        ...(config.links ?? [])
          .filter(([label]) => HEADER.includes(label))
          .sort(([a], [b]) => HEADER.indexOf(a) - HEADER.indexOf(b)),
      ]
  const item = ([label, href]) => {
    const current = !absolute(href) && here !== null && normal(href) === here ? ' aria-current="page"' : ''
    return `<li><a href="${at(href)}"${current}>${esc(label)}</a></li>`
  }
  const list = links.map(item).join('\n')
  const logo = config.logo ? at(config.logo) : tool ? `${hub}images/logos/${tool.slug}.svg` : `${hub}images/logo.svg`
  const own = config.hub
    ? ''
    : `<a class="wb-tool" href="${at('') || './'}"><img src="${logo}" alt="" width="26" height="26">${esc(name)}</a>\n`
  return `<header class="wb-header${config.hub ? ' wb-hub' : ''}">
<div class="wb-bar">
<a class="wb-home" href="${config.hub ? './' : hub}" aria-label="Ember Workbench"><img src="${config.hub ? logo : `${hub}images/logo.svg`}" alt="" width="26" height="26"><span>Ember Workbench</span></a>
${own}<nav class="wb-nav" aria-label="Site">
<ul>
${list}
</ul>
</nav>
${searchControl(family, 'header')}
<details class="wb-menu">
<summary>Menu</summary>
<nav aria-label="Site menu">
<ul>
${list}
</ul>
</nav>
</details>
</div>
</header>`
}

/**
 * The footer HTML of one page.
 * `up` is the path from the page to the site root ('' or '../'), or an absolute base URL.
 * `page` is the path of the page from the site root, so a link to the page itself is left out.
 */
export function renderFooter(config, family, { up = '', page = 'index.html' } = {}) {
  const tool = family.tools.find(t => t.slug === config.slug)
  if (config.slug && !tool) throw new Error(`no tool "${config.slug}" in family.json`)
  const name = tool?.name ?? config.name
  if (!name) throw new Error('workbench-footer.json needs a name or a slug')
  // With indexFile, a link to a folder names its file, so the pages also open from file://.
  const file = href =>
    config.indexFile && (href === '' || href.endsWith('/')) ? `${href}${config.indexFile}` : href
  const at = href => (absolute(href) ? href : file(`${up}${href}`))
  const logo = config.logo ? at(config.logo) : `${family.workbench.url}images/logos/${tool.slug}.svg`
  const home = at('') || './'

  const links = [...(config.links ?? [])]
  for (const [label] of links)
    if (!ORDER.includes(label)) throw new Error(`unknown link "${label}": use one of ${ORDER.join(', ')}`)
  const here = absolute(up) || page === null ? null : normal(page)
  const shown = links.filter(([, href]) => absolute(href) || normal(href) !== here)
  if (up !== '' && !shown.some(([label]) => label === 'Home')) shown.push(['Home', ''])
  shown.sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b))

  const holder = family.holder
  const more = (config.holders ?? []).map(h => ` <span>and ${esc(h)}</span>`).join('')
  const item = t => {
    const current = t.slug === config.slug ? ' aria-current="page"' : ''
    return `<li><a href="${t.url}"${current}><img src="${family.workbench.url}images/logos/${t.slug}.svg" alt="" width="16" height="16">${esc(t.name)}</a></li>`
  }
  for (const t of family.tools)
    if (!KINDS.some(([kind]) => kind === t.kind)) throw new Error(`family.json: "${t.slug}" needs a kind: library, app or tooling`)
  // One labelled row for each kind that has a tool.
  const rows = KINDS.map(([kind, label]) => [kind, label, family.tools.filter(t => t.kind === kind)])
    .filter(([, , of]) => of.length)
    .map(
      ([kind, label, of]) =>
        `<div class="wb-kind"><span>${label}</span>\n<ul class="wb-tools" data-kind="${kind}">\n${of.map(item).join('\n')}\n</ul>\n</div>`,
    )
  const lead = tool ? 'Part of Ember Workbench' : 'More from Ember Workbench'
  const badge = config.hub
    ? ''
    : `<p class="wb-family"><a href="${family.workbench.url}"><img src="${family.workbench.url}images/logo.svg" alt="" width="16" height="16"> ${lead}</a></p>\n`

  return `<footer class="wb-footer">
<div class="wb-inner">
<div class="wb-row">
<a class="wb-name" href="${home}"><img src="${logo}" alt="" width="30" height="30">${esc(name)}</a>
<ul class="wb-links">
${shown.map(([label, href]) => `<li><a href="${at(href)}">${esc(label)}</a></li>`).join('\n')}
</ul>
${searchControl(family, 'footer')}
</div>
<div class="wb-kinds">
${rows.join('\n')}
</div>
${config.notice ? `<p class="wb-notice">${config.notice}</p>\n` : ''}<div class="wb-end">
<p class="wb-brand">MIT © <a class="wb-holder" href="${holder.url}"><img src="${holder.photo}" alt="" width="22" height="22">${esc(holder.name)}</a>${more}</p>
${badge}<ul class="wb-links">
<li><a href="${family.workbench.url}status/">Status</a></li>
<li><a href="${family.workbench.url}knowledge-base/">Knowledge base</a></li>
</ul>
</div>
</div>
</footer>`
}

/** Markup with no layout whitespace, so a formatter (Prettier) does not make a footer old. */
export const squash = html =>
  html
    .replace(/<!--\s*prettier-ignore\s*-->/g, '')
    .replace(/\s*\/>/g, '>')
    .replace(/\s+/g, '')

/** A page with the footer between the markers, and the link to the footer CSS in the head. */
export function stampPage(html, footer, up) {
  const block = `${START}\n<!-- prettier-ignore -->\n${footer}\n${END}`
  let out
  if (html.includes(START)) {
    const a = html.indexOf(START)
    const b = html.indexOf(END, a)
    if (b < 0) throw new Error('the page has the start marker of the footer, but no end marker')
    out = html.slice(0, a) + block + html.slice(b + END.length)
  } else {
    // The first write: the footer of the page is its last <footer> before </body>.
    const body = html.lastIndexOf('</body>')
    const a = html.lastIndexOf('<footer', body < 0 ? html.length : body)
    if (a < 0) throw new Error('the page has no <footer> and no footer markers')
    const b = html.indexOf('</footer>', a)
    out = html.slice(0, a) + block + html.slice(b + '</footer>'.length)
  }
  if (!out.includes(CSS_LINK)) {
    const head = out.indexOf('</head>')
    if (head < 0) throw new Error('the page has no </head>')
    out = `${out.slice(0, head)}<link rel="stylesheet" href="${up}${CSS_LINK}">\n${out.slice(head)}`
  }
  return out
}

/** A page with the shared header between its markers. */
export function stampHeader(html, header) {
  const block = `${HEAD_START}\n<!-- prettier-ignore -->\n${header}\n${HEAD_END}`
  const marked = html.indexOf(HEAD_START)
  if (marked >= 0) {
    const end = html.indexOf(HEAD_END, marked)
    if (end < 0) throw new Error('the page has the start marker of the header, but no end marker')
    return html.slice(0, marked) + block + html.slice(end + HEAD_END.length)
  }
  // The first write: the header takes the place of the old bar.
  const from = html.search(/<nav[^>]*class="[^"]*\bsite-nav\b/)
  if (from < 0) throw new Error('the page has no nav.site-nav and no header markers')
  const tags = /<nav\b|<\/nav>/g
  tags.lastIndex = from
  let depth = 0
  for (let m = tags.exec(html); m; m = tags.exec(html)) {
    depth += m[0] === '</nav>' ? -1 : 1
    if (depth === 0) return html.slice(0, from) + block + html.slice(tags.lastIndex)
  }
  throw new Error('the nav.site-nav of the page has no end')
}

/** A template-only Glimmer component with the header. */
export function gtsHeader(header) {
  return gtsComponent(header).replaceAll('WorkbenchFooter', 'WorkbenchHeader')
}

/** A template-only Glimmer component with the footer. */
export function gtsComponent(footer) {
  const template = footer.replace(/\{\{/g, '\\{{')
  return `// Written by scripts/workbench-footer/footer.mjs from workbench-footer.json. Do not edit.
const WorkbenchFooter = <template>
${template}
</template>;

export default WorkbenchFooter;
`
}

const sha = text => createHash('sha256').update(text).digest('hex')
const kitDir = root => join(root, 'scripts/workbench-footer')

/** The files to write: a map from the path in the repo to [the new text, compare squashed]. */
export function plan(root) {
  const read = path => readFileSync(join(root, path), 'utf8')
  const config = JSON.parse(read('workbench-footer.json'))
  const kit = existsSync(join(kitDir(root), 'family.json'))
    ? kitDir(root)
    : dirname(fileURLToPath(import.meta.url))
  const family = JSON.parse(readFileSync(join(kit, 'family.json'), 'utf8'))
  const css = readFileSync(join(kit, 'footer.css'), 'utf8')
  const landing = config.header ? readFileSync(join(kit, 'landing.css'), 'utf8') : null
  const guide = config.header ? readFileSync(join(kit, 'guide.css'), 'utf8') : null
  const out = new Map()
  for (const target of config.targets ?? []) {
    if (target.type === 'html') {
      out.set(posix.join(target.root, CSS_LINK), [css, false])
      if (landing && !config.hub) out.set(posix.join(target.root, 'workbench-landing.css'), [landing, false])
      // A static guide loads the guide styles too: "guide": true.
      if (guide && target.guide) out.set(posix.join(target.root, 'workbench-guide.css'), [guide, false])
      for (const page of target.pages) {
        const file = posix.join(target.root, page)
        const up = '../'.repeat(page.split('/').length - 1)
        const footer = renderFooter(config, family, { up, page })
        let text = stampPage(read(file), footer, up)
        if (config.header) text = stampHeader(text, renderHeader(config, family, { up, page }))
        out.set(file, [text, true])
      }
    } else if (target.type === 'gts') {
      const footer = renderFooter(config, family, { up: target.base, page: null })
      out.set(target.file, [gtsComponent(footer), true])
      if (target.header) {
        const header = renderHeader(config, family, { up: target.base, page: null })
        out.set(target.header, [gtsHeader(header), true])
      }
      if (guide && target.css) out.set(target.css.replace(/[^/]*$/, 'workbench-guide.css'), [guide, false])
      if (target.css) out.set(target.css, [css, false])
    } else throw new Error(`unknown target type "${target.type}"`)
  }
  return out
}

/** Writes the footers. Returns the paths that changed. */
export function write(root) {
  const changed = []
  for (const [path, [text, squashed]] of plan(root)) {
    const file = join(root, path)
    const now = existsSync(file) ? readFileSync(file, 'utf8') : null
    // A page that differs only in layout (a formatter) keeps its layout.
    if (now !== null && (now === text || (squashed && squash(now) === squash(text)))) continue
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    changed.push(path)
  }
  return changed
}

/** The problems of the repo, one line each. Empty when each footer is current. */
export function check(root) {
  const problems = []
  // The source repo has no copy of the kit, so it has no lock.
  const lockFile = join(kitDir(root), 'lock.json')
  if (!existsSync(kitDir(root))) {
    // no copy: plan() uses the kit next to this file
  } else if (existsSync(lockFile)) {
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'))
    for (const [name, hash] of Object.entries(lock.files)) {
      const file = join(kitDir(root), name)
      if (!existsSync(file)) problems.push(`scripts/workbench-footer/${name} is missing`)
      else if (sha(readFileSync(file)) !== hash)
        problems.push(`scripts/workbench-footer/${name} has a hand edit: change the source, then sync`)
    }
  } else problems.push('scripts/workbench-footer/lock.json is missing')
  for (const [path, [text, squashed]] of plan(root)) {
    const file = join(root, path)
    const now = existsSync(file) ? readFileSync(file, 'utf8') : null
    const same = now !== null && (squashed ? squash(now) === squash(text) : now === text)
    if (!same) problems.push(`${path} is not current: run node scripts/workbench-footer/footer.mjs`)
  }
  return problems
}

/** Copies the kit from a folder or a URL into scripts/workbench-footer/, and writes the lock. */
export async function copyKit(root, from) {
  const get = async name =>
    /^https?:/.test(from)
      ? await (await fetch(new URL(name, from.endsWith('/') ? from : `${from}/`))).text()
      : readFileSync(join(from, name), 'utf8')
  mkdirSync(kitDir(root), { recursive: true })
  const lock = { source: SOURCE, files: {} }
  for (const name of KIT) {
    const text = await get(name)
    writeFileSync(join(kitDir(root), name), text)
    lock.files[name] = sha(text)
  }
  lock.version = JSON.parse(readFileSync(join(kitDir(root), 'family.json'), 'utf8')).version
  writeFileSync(join(kitDir(root), 'lock.json'), JSON.stringify(lock, null, 2) + '\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  // The repo root: the folder with workbench-footer.json, from the current folder up.
  let root = process.cwd()
  while (!existsSync(join(root, 'workbench-footer.json')) && dirname(root) !== root) root = dirname(root)
  if (!existsSync(join(root, 'workbench-footer.json'))) {
    console.error('workbench-footer: no workbench-footer.json in this folder or above it')
    process.exit(2)
  }
  if (args[0] === '--check') {
    const problems = check(root)
    for (const p of problems) console.error(`workbench-footer: ${p}`)
    if (!problems.length) console.log('workbench-footer: ok')
    process.exit(problems.length ? 1 : 0)
  }
  let changed = null
  if (args[0] === '--from') {
    await copyKit(root, args[1] ?? SOURCE)
    // Write with the new copy, not with this one: the markup can be different.
    changed = (await import(`${pathToFileURL(join(kitDir(root), 'footer.mjs'))}?new`)).write(root)
  }
  changed ??= write(root)
  console.log(`workbench-footer: ${changed.length ? `wrote ${changed.join(', ')}` : 'no change'}`)
}
