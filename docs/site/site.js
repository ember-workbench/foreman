// The colours of the code samples: one pass over the text of each sample. The look of the page
// (workbench-landing.css) has the colours. With no script, a sample is plain text.
const TOKENS = [
  ['c', /\/\/[^\n]*|(?<!\S)#[^\n]*/],
  ['t', /'[^'\n]*'|"[^"\n]*"|`[^`]*`/],
  ['f', /<\/?[A-Za-z:][\w.:]*|@[a-z][\w-]*(?:\/[\w-]+)?/],
  [
    'k',
    /\b(?:import|from|export|const|let|new|await|async|return|for|of|as|if|def|class|lambda|do|end|mount|npx|pnpm|add(?!:)|Created)\b/,
  ],
  ['n', /\b(?:\d[\d.]*|true|false|True|False|None|null)\b/],
]
const ANY = new RegExp(TOKENS.map(([, rule]) => `(${rule.source})`).join('|'), 'g')

for (const code of document.querySelectorAll('.wb-page pre > code')) {
  const text = code.textContent
  const parts = []
  let end = 0
  for (const match of text.matchAll(ANY)) {
    const mark = document.createElement('i')
    mark.className = TOKENS[match.slice(1).findIndex(group => group !== undefined)][0]
    mark.textContent = match[0]
    parts.push(text.slice(end, match.index), mark)
    end = match.index + match[0].length
  }
  code.replaceChildren(...parts, text.slice(end))
}
