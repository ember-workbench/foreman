// Renders the share image (og:image, 1200 x 630) of a site from its landing page.
//
//   node scripts/workbench-footer/card.mjs <landing page> <image.png>
//
// The gem, the name, the headline and the drawing come from the page itself, so the image cannot
// say something that the page does not say. Render it again when the headline or the drawing
// changes. It uses the Playwright of the repo: `playwright`, `playwright-core` or
// `@playwright/test`. CHROME_BIN sets a different browser.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const WIDTH = 1200
export const HEIGHT = 630
const MARGIN = 72

const CSS = `
  html, body { margin: 0; padding: 0; background: #1b1c1e; overflow: hidden; }
  body > :not(.wb-card) { display: none !important; }
  .wb-card.wb-card {
    position: fixed; inset: 0 auto auto 0; z-index: 9999;
    box-sizing: border-box; width: ${WIDTH}px; height: ${HEIGHT}px; max-width: none; margin: 0;
    padding: 60px ${MARGIN}px 0; overflow: hidden; background: #1b1c1e; color: #ededee;
    font-family: 'Mona Sans', system-ui, sans-serif;
  }
  .wb-card .wb-card-name { display: flex; align-items: center; gap: 16px; font-size: 32px; font-weight: 600; line-height: 1; }
  .wb-card .wb-card-name img { width: 52px; height: 52px; margin: 0; }
  .wb-card .wb-card-title {
    max-width: none; margin: 34px 0 0; padding: 0; color: #ededee; font-family: inherit;
    font-size: 68px; font-weight: 500; line-height: 1.06; letter-spacing: -0.03em; text-wrap: balance;
  }
  .wb-card .wb-card-art { position: absolute; left: ${MARGIN}px; transform-origin: 0 0; }
`

// Runs in the page. It moves the drawing into the card, at the size that the page gives it.
function compose({ css, space }) {
  const text = node => node.textContent.replace(/\s+/g, ' ').trim()
  const tool = document.querySelector('.wb-header .wb-tool') ?? document.querySelector('.wb-header .wb-home')
  const title = document.querySelector('.wb-page h1, main h1, h1')
  const art = document.querySelector('.stage .fg, .desk-art > *')
  if (!tool || !title || !art) throw new Error('The page needs the shared header, an h1 and a drawing (.stage .fg).')
  const width = art.offsetWidth
  // The styles of the drawing need its parents, so the card is a copy of them.
  let host = document.createElement('div')
  host.className = 'wb-card-art'
  host.style.width = `${width}px`
  const card = document.createElement('div')
  const shell = art.closest('.wb-page')
  card.className = `${shell?.className ?? ''} wb-card`
  if (shell) card.style.cssText = shell.style.cssText
  const name = document.createElement('div')
  name.className = 'wb-card-name'
  const gem = document.createElement('img')
  gem.src = tool.querySelector('img').src
  gem.alt = ''
  name.append(gem, text(tool))
  const heading = document.createElement('p')
  heading.className = 'wb-card-title'
  heading.textContent = text(title)
  const chain = []
  for (let node = art.parentElement; node && node !== shell && node !== document.body; node = node.parentElement) chain.push(node)
  card.append(name, heading, host)
  for (const node of chain.reverse()) {
    const copy = node.cloneNode(false)
    copy.removeAttribute('id')
    copy.style.cssText += ';zoom:1!important;display:block!important;margin:0!important;padding:0!important;left:0!important;top:0!important;width:100%!important;max-width:none!important;height:auto!important;transform:none!important;position:static!important;overflow:visible!important'
    host.append(copy)
    host = copy
  }
  art.style.cssText += `;position:relative;left:0;top:0;margin:0;zoom:1;width:${width}px`
  host.append(art)
  const style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  document.body.append(card)
  const drawing = card.querySelector('.wb-card-art')
  // The drawing ends at the right margin, below the headline.
  drawing.style.transform = `scale(${space / art.offsetWidth})`
  return Promise.all([document.fonts.ready, gem.decode()]).then(() => {
    drawing.style.top = `${heading.getBoundingClientRect().bottom + 44}px`
    return { name: text(tool), title: text(title) }
  })
}

/** Renders the card in a Playwright page that shows the landing page. */
export async function renderCard(page, path) {
  await page.evaluate(() => document.fonts.ready)
  const card = await page.evaluate(compose, { css: CSS, space: WIDTH - 2 * MARGIN })
  await page.screenshot({ path, clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT } })
  return card
}

async function chromium() {
  const require = createRequire(join(process.cwd(), 'package.json'))
  for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
    try {
      const module = await import(pathToFileURL(require.resolve(name)).href)
      return module.chromium ?? module.default.chromium
    } catch {
      // Try the next name.
    }
  }
  throw new Error('This command needs Playwright. Run it with `pnpm dlx`, or in a repo that has it.')
}

async function main([input, output]) {
  if (!input || !output || !existsSync(input)) {
    throw new Error('Usage: node card.mjs <landing page> <image.png>')
  }
  const browser = await (await chromium()).launch({ executablePath: process.env.CHROME_BIN })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(pathToFileURL(resolve(input)).href, { waitUntil: 'networkidle' })
    const { title } = await renderCard(page, resolve(output))
    console.log(`card: wrote ${output} ("${title}")`)
  } finally {
    await browser.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
