#!/usr/bin/env node
// The Ember Workbench "Works on" rack: the hosts that the server packages of a tool plug into.
//
// The source is ember-workbench/works-on/ in joegaudet.github.io. Each Workbench repo with server
// packages has a copy at scripts/workbench-works-on/. Do not edit a copy: change the source, then
// update each repo.
//
//   node scripts/workbench-works-on/works-on.mjs               write the rack into each target page
//   node scripts/workbench-works-on/works-on.mjs --check       exit 1 when a rack is not current,
//                                                              the kit has a hand edit, or an entry
//                                                              names a folder that is not in the repo
//   node scripts/workbench-works-on/works-on.mjs --registries  read the version of each package from
//                                                              its registry, then write
//   node scripts/workbench-works-on/works-on.mjs --from DIR    copy the kit from DIR (or a URL), then write
//
// The settings of a repo are in workbench-works-on.json at the repo root:
//
//   tool     the slug of the tool, as in the footer kit (family.json)
//   name     the name of the tool
//   repo     the GitHub URL of the repo, for the source links
//   branch   the default branch (default: main)
//   accent   [light, dark]: the tint of the site, for the selected gem and the labels
//   shelves  [{ label, entries }]: the labelled rows of the rack, in order
//   targets  where to write the rack:
//            { "type": "html", "root": "docs/site", "pages": ["index.html"] }
//            A page holds the two markers (START and END) where the rack goes.
//
// An entry is one package for one host:
//
//   host      the id of a host in hosts.json
//   package   the name of the package on its registry (Maven: "group:artifact")
//   registry  npm, rubygems, pypi, packagist, maven, nuget or go
//   version   the latest version on the registry, or null when it is not released.
//             --registries writes it. A 0.0.0 claim stub or a Go pseudo-version is not a release
//   path      the folder of the package in the repo; --check fails when it is not there
//   install   the install command. A package with no release shows it with no Copy button
//   shell     optional: false when install is a line for a build file (Gradle, Maven), not a
//             shell command. The rack then shows it with no "$" prompt
//   note      one sentence: what the package does for this host
//   guide     optional: the path of the guide page from the site root, or a URL
//   snippet   optional: { "language": "ruby", "code": "..." }, shown as text. A site that colours
//             its code when it builds (Shiki) leaves it out: --check compares the plain text
//
// The script writes the rack between the markers, a link to workbench-works-on.css in the head,
// the script workbench-works-on.js before </body>, and copies of rack.css and rack.js at
// <root>/workbench-works-on.css and <root>/workbench-works-on.js.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const KIT = ['hosts.json', 'works-on.mjs', 'rack.css', 'rack.js', 'README.md']
const SOURCE =
  'https://raw.githubusercontent.com/joegaudet/joegaudet.github.io/master/ember-workbench/works-on/'
export const GEMS = 'https://ember-workbench.dev/images/hosts/'
export const START = '<!-- workbench-works-on: written by scripts/workbench-works-on/works-on.mjs; do not edit -->'
export const END = '<!-- /workbench-works-on -->'
const CSS_FILE = 'workbench-works-on.css'
const JS_FILE = 'workbench-works-on.js'

const esc = text =>
  String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const absolute = href => /^(https?:)?\/\//.test(href)

/** A Go module path for the proxy: each capital letter is "!" and the small letter. */
const goPath = module => module.replace(/[A-Z]/g, c => `!${c.toLowerCase()}`)
/** A Go pseudo-version: no tag, only a commit. */
export const isPseudo = v => /-(\d+\.)?\d{14}-[0-9a-f]{12}$/.test(v)

/**
 * The registries. `url` is the page of a package. `latest` reads the latest release with `get`
 * (a fetch that gives null for a 404), and gives null when there is no release.
 */
export const REGISTRIES = {
  npm: {
    name: 'npm',
    url: p => `https://www.npmjs.com/package/${p}`,
    latest: async (p, get) => {
      const body = await get(`https://registry.npmjs.org/${p.replace('/', '%2f')}/latest`)
      return body && body.version !== '0.0.0' ? body.version : null
    },
  },
  rubygems: {
    name: 'RubyGems',
    url: p => `https://rubygems.org/gems/${p}`,
    latest: async (p, get) => {
      const body = await get(`https://rubygems.org/api/v1/versions/${p}/latest.json`)
      return body && body.version !== 'unknown' && body.version !== '0.0.0' ? body.version : null
    },
  },
  pypi: {
    name: 'PyPI',
    url: p => `https://pypi.org/project/${p}/`,
    latest: async (p, get) => {
      const body = await get(`https://pypi.org/pypi/${p}/json`)
      return body && body.info.version !== '0.0.0' ? body.info.version : null
    },
  },
  packagist: {
    name: 'Packagist',
    url: p => `https://packagist.org/packages/${p}`,
    latest: async (p, get) => {
      const body = await get(`https://packagist.org/packages/${p}.json`)
      if (!body) return null
      const stable = Object.keys(body.package.versions).filter(v => /^v?\d+\.\d+\.\d+$/.test(v))
      stable.sort((a, b) => compare(b.replace(/^v/, ''), a.replace(/^v/, '')))
      return stable[0] ?? null
    },
  },
  maven: {
    name: 'Maven Central',
    url: p => `https://central.sonatype.com/artifact/${p.replace(':', '/')}`,
    latest: async (p, get) => {
      const [group, artifact] = p.split(':')
      const xml = await get(
        `https://repo1.maven.org/maven2/${group.replace(/\./g, '/')}/${artifact}/maven-metadata.xml`,
        'text',
      )
      return xml?.match(/<release>([^<]+)<\/release>/)?.[1] ?? null
    },
  },
  nuget: {
    name: 'NuGet',
    url: p => `https://www.nuget.org/packages/${p}`,
    latest: async (p, get) => {
      const body = await get(`https://api.nuget.org/v3-flatcontainer/${p.toLowerCase()}/index.json`)
      return body?.versions?.at(-1) ?? null
    },
  },
  go: {
    name: 'the Go proxy',
    url: p => `https://pkg.go.dev/${p}`,
    latest: async (p, get) => {
      const body = await get(`https://proxy.golang.org/${goPath(p)}/@latest`)
      return body && !isPseudo(body.Version) ? body.Version : null
    },
  },
}

/** Compares two versions of the form 1.2.3. */
function compare(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  return 0
}

/** Each entry of the settings, in the order of the rack. */
export const entries = config => config.shelves.flatMap(s => s.entries)

/** The problems of the settings, one line each. With `root`, also the folders of the packages. */
export function validate(config, hosts, root = null) {
  const problems = []
  const byId = new Map(hosts.hosts.map(h => [h.id, h]))
  for (const key of ['tool', 'name', 'repo', 'shelves'])
    if (!config[key]) problems.push(`workbench-works-on.json needs "${key}"`)
  if (problems.length) return problems
  const seen = new Set()
  for (const shelf of config.shelves) {
    if (!shelf.label || !shelf.entries?.length) problems.push('each shelf needs a label and one entry or more')
    for (const e of shelf.entries ?? []) {
      const at = `workbench-works-on.json: ${e.host ?? '(no host)'}`
      if (!byId.has(e.host)) problems.push(`${at}: no host "${e.host}" in hosts.json`)
      if (seen.has(e.host)) problems.push(`${at}: the host is in the rack two times`)
      seen.add(e.host)
      for (const key of ['package', 'registry', 'path', 'install', 'note'])
        if (!e[key]) problems.push(`${at}: needs "${key}"`)
      if (e.registry && !REGISTRIES[e.registry])
        problems.push(`${at}: unknown registry "${e.registry}": use ${Object.keys(REGISTRIES).join(', ')}`)
      if (!('version' in e)) problems.push(`${at}: needs "version" (null when it is not released)`)
      if ('shell' in e && e.shell !== false) problems.push(`${at}: "shell" is false or not there`)
      if (root && e.path && !existsSync(join(root, e.path)))
        problems.push(`${at}: names ${e.path}, which is not in the repo`)
    }
  }
  return problems
}

/** The status of an entry: its registry and version, or the next release. */
export const status = e =>
  e.version
    ? `<span class="wo-status is-ok">On ${REGISTRIES[e.registry].name} · ${esc(e.version)}</span>`
    : '<span class="wo-status is-next">Next release</span>'

/**
 * The rack HTML: the gems in their shelves, then one panel for each host.
 * `up` is the path from the page to the site root, for a relative guide link.
 */
export function renderRack(config, hosts, { up = '', gems = GEMS } = {}) {
  const problems = validate(config, hosts)
  if (problems.length) throw new Error(problems.join('\n'))
  const byId = new Map(hosts.hosts.map(h => [h.id, h]))
  const all = entries(config)
  const first = all[0].host
  const gem = (id, size) =>
    `<img src="${gems}${id}.svg" alt="" width="${size}" height="${size}" loading="lazy" decoding="async">`
  const accent = config.accent ? ` style="--wo-accent:light-dark(${config.accent[0]},${config.accent[1]})"` : ''
  const branch = config.branch ?? 'main'

  const shelves = config.shelves.map(
    shelf => `<div class="wo-shelf">
<p class="wo-shelf-label"><span>${esc(shelf.label)}</span><span>${shelf.entries.length}</span></p>
<ul class="wo-gems">
${shelf.entries
  .map(e => {
    const host = byId.get(e.host)
    const next = e.version ? '' : '<span class="wo-next"><span class="wo-sr">, </span>Next<span class="wo-sr"> release</span></span>'
    return `<li><a class="wo-gem${e.version ? '' : ' is-next'}" href="#servers-${e.host}" data-host="${e.host}"${e.host === first ? ' aria-current="true"' : ''}>${gem(e.host, 48)}<span class="wo-name">${esc(host.name)}</span>${next}</a></li>`
  })
  .join('\n')}
</ul>
</div>`,
  )

  const panels = all.map(e => {
    const host = byId.get(e.host)
    const reg = REGISTRIES[e.registry]
    // "Node Node": the language of a runtime can be its name.
    const lang = host.language && host.language !== host.name ? ` <span class="wo-lang">${esc(host.language)}</span>` : ''
    const links = []
    if (e.version) links.push(`<a href="${reg.url(e.package)}"><code>${esc(e.package)}</code> on ${reg.name}</a>`)
    if (e.guide) links.push(`<a href="${absolute(e.guide) ? e.guide : `${up}${e.guide}`}">Guide: ${esc(host.name)}</a>`)
    links.push(`<a href="${config.repo}/tree/${branch}/${e.path}">Source</a>`)
    // A package with no release: the command does not work yet, so it has no Copy button.
    const copy = e.version
      ? `<button type="button" class="wo-copy" data-copy="${esc(e.install)}" hidden>Copy</button>`
      : '<span class="wo-later">After the release</span>'
    const snippet = e.snippet
      ? `\n<pre class="wo-snippet" tabindex="0"><code class="language-${esc(e.snippet.language)}">${esc(e.snippet.code)}</code></pre>`
      : ''
    return `<section class="wo-panel" id="servers-${e.host}" data-host="${e.host}" data-palette-section="Works on › ${esc(host.name)}" aria-labelledby="servers-${e.host}-title">
<div class="wo-panel-head">${gem(e.host, 44)}<div><h3 id="servers-${e.host}-title">${esc(host.name)}${lang}</h3>
<p>${esc(e.note)}</p></div>
${status(e)}</div>
<div class="wo-install${e.shell === false ? ' is-line' : ''}"><code>${esc(e.install)}</code>${copy}</div>${snippet}
<ul class="wo-links">
${links.map(l => `<li>${l}</li>`).join('\n')}
</ul>
</section>`
  })

  return `<div class="wo" data-works-on="${esc(config.tool)}"${accent}>
<nav class="wo-rack" aria-label="The hosts of ${esc(config.name)}">
${shelves.join('\n')}
</nav>
<div class="wo-panels">
${panels.join('\n')}
</div>
</div>`
}

/** Markup with no layout whitespace, so a formatter (Prettier) does not make a rack old. */
export const squash = html =>
  html
    .replace(/<!--\s*prettier-ignore\s*-->/g, '')
    .replace(/\s*\/>/g, '>')
    .replace(/\s+/g, '')

/** A page with the rack between the markers, the CSS link in the head and the script at the end. */
export function stampPage(html, rack, up) {
  const a = html.indexOf(START)
  const b = html.indexOf(END, a)
  if (a < 0 || b < 0)
    throw new Error(`the page has no rack markers: put ${START} and ${END} where the rack goes`)
  let out = `${html.slice(0, a)}${START}\n<!-- prettier-ignore -->\n${rack}\n${html.slice(b)}`
  if (!out.includes(`href="${up}${CSS_FILE}"`)) {
    const head = out.indexOf('</head>')
    if (head < 0) throw new Error('the page has no </head>')
    out = `${out.slice(0, head)}<link rel="stylesheet" href="${up}${CSS_FILE}">\n${out.slice(head)}`
  }
  if (!out.includes(`src="${up}${JS_FILE}"`)) {
    const body = out.lastIndexOf('</body>')
    if (body < 0) throw new Error('the page has no </body>')
    out = `${out.slice(0, body)}<script src="${up}${JS_FILE}" defer></script>\n${out.slice(body)}`
  }
  return out
}

const sha = text => createHash('sha256').update(text).digest('hex')
const kitDir = root => join(root, 'scripts/workbench-works-on')
const here = () => dirname(fileURLToPath(import.meta.url))
/** The kit folder: the copy in the repo, else the folder of this file (the source repo). */
const kit = root => (existsSync(join(kitDir(root), 'hosts.json')) ? kitDir(root) : here())

export const readConfig = root => JSON.parse(readFileSync(join(root, 'workbench-works-on.json'), 'utf8'))
export const readHosts = root => JSON.parse(readFileSync(join(kit(root), 'hosts.json'), 'utf8'))

/** The files to write: a map from the path in the repo to [the new text, compare squashed]. */
export function plan(root) {
  const config = readConfig(root)
  const hosts = readHosts(root)
  const css = readFileSync(join(kit(root), 'rack.css'), 'utf8')
  const js = readFileSync(join(kit(root), 'rack.js'), 'utf8')
  const out = new Map()
  for (const target of config.targets ?? []) {
    if (target.type !== 'html') throw new Error(`unknown target type "${target.type}"`)
    out.set(posix.join(target.root, CSS_FILE), [css, false])
    out.set(posix.join(target.root, JS_FILE), [js, false])
    for (const page of target.pages) {
      const file = posix.join(target.root, page)
      const up = '../'.repeat(page.split('/').length - 1)
      const rack = renderRack(config, hosts, { up })
      out.set(file, [stampPage(readFileSync(join(root, file), 'utf8'), rack, up), true])
    }
  }
  return out
}

/** Writes the racks. Returns the paths that changed. */
export function write(root) {
  const changed = []
  for (const [path, [text, squashed]] of plan(root)) {
    const file = join(root, path)
    const now = existsSync(file) ? readFileSync(file, 'utf8') : null
    if (now !== null && (now === text || (squashed && squash(now) === squash(text)))) continue
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    changed.push(path)
  }
  return changed
}

/** The problems of the repo, one line each. Empty when each rack is current. */
export function check(root) {
  const problems = []
  if (existsSync(kitDir(root))) {
    const lockFile = join(kitDir(root), 'lock.json')
    if (!existsSync(lockFile)) problems.push('scripts/workbench-works-on/lock.json is missing')
    else
      for (const [name, hash] of Object.entries(JSON.parse(readFileSync(lockFile, 'utf8')).files)) {
        const file = join(kitDir(root), name)
        if (!existsSync(file)) problems.push(`scripts/workbench-works-on/${name} is missing`)
        else if (sha(readFileSync(file)) !== hash)
          problems.push(`scripts/workbench-works-on/${name} has a hand edit: change the source, then sync`)
      }
  }
  const settings = validate(readConfig(root), readHosts(root), root)
  if (settings.length) return [...problems, ...settings]
  for (const [path, [text, squashed]] of plan(root)) {
    const file = join(root, path)
    const now = existsSync(file) ? readFileSync(file, 'utf8') : null
    const same = now !== null && (squashed ? squash(now) === squash(text) : now === text)
    if (!same) problems.push(`${path} is not current: run node scripts/workbench-works-on/works-on.mjs`)
  }
  return problems
}

/** A fetch for the registries: the JSON (or the text) of a URL, or null for a 404 or a 410. */
export const httpGet = async (url, as = 'json') => {
  const res = await fetch(url, { headers: { accept: as === 'json' ? 'application/json' : '*/*' } })
  if (res.status === 404 || res.status === 410) return null
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return as === 'json' ? res.json() : res.text()
}

/**
 * Reads the version of each entry from its registry, and writes it into the settings.
 * Returns one row for each entry. A failed request stops the run, and the file does not change.
 */
export async function registries(root, get = httpGet) {
  const file = join(root, 'workbench-works-on.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  const rows = []
  for (const e of entries(config)) {
    const version = await REGISTRIES[e.registry].latest(e.package, get)
    rows.push({ host: e.host, package: e.package, registry: REGISTRIES[e.registry].name, version, was: e.version })
    e.version = version
  }
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
  return rows
}

/** Copies the kit from a folder or a URL into scripts/workbench-works-on/, and writes the lock. */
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
  lock.version = JSON.parse(readFileSync(join(kitDir(root), 'hosts.json'), 'utf8')).version
  writeFileSync(join(kitDir(root), 'lock.json'), JSON.stringify(lock, null, 2) + '\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  // The repo root: the folder with workbench-works-on.json, from the current folder up.
  let root = process.cwd()
  while (!existsSync(join(root, 'workbench-works-on.json')) && dirname(root) !== root) root = dirname(root)
  if (!existsSync(join(root, 'workbench-works-on.json'))) {
    console.error('workbench-works-on: no workbench-works-on.json in this folder or above it')
    process.exit(2)
  }
  if (args[0] === '--check') {
    const problems = check(root)
    for (const p of problems) console.error(`workbench-works-on: ${p}`)
    if (!problems.length) console.log('workbench-works-on: ok')
    process.exit(problems.length ? 1 : 0)
  }
  if (args[0] === '--from') {
    await copyKit(root, args[1] ?? SOURCE)
    // This script can be the old copy, so the new copy writes the racks.
    execFileSync(process.execPath, [join(kitDir(root), 'works-on.mjs')], { cwd: root, stdio: 'inherit' })
    process.exit(0)
  }
  if (args[0] === '--registries')
    for (const r of await registries(root)) {
      const change = r.was === r.version ? '' : `  (was ${r.was ?? 'not released'})`
      console.log(`${r.host.padEnd(14)}${r.package.padEnd(44)}${r.registry.padEnd(16)}${r.version ?? 'not released'}${change}`)
    }
  const changed = write(root)
  console.log(`workbench-works-on: ${changed.length ? `wrote ${changed.join(', ')}` : 'no change'}`)
}
