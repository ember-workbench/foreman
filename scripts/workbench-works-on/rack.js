// The Ember Workbench "Works on" rack. Written by the Works on kit (ember-workbench/works-on/ in
// joegaudet.github.io). Do not edit this copy.
//
// It shows one panel at a time. A gem selects its host, and the address gets #servers-<host>, so
// a link (from the command palette, a chat or a page) opens that panel. The address of the heading
// of a panel (#servers-<host>-title) opens it too. Copy copies the install command. With no script,
// the rack still works: the first panel shows, and a gem shows its panel through :target. On a
// phone the panels are under the rack, so the script scrolls to the panel when its head is not in
// view.
;(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)')
  for (const wo of document.querySelectorAll('[data-works-on]')) {
    const gems = [...wo.querySelectorAll('.wo-gem')]
    const panels = [...wo.querySelectorAll('.wo-panel')]
    if (!gems.length) continue
    const open = host => {
      if (!panels.some(p => p.dataset.host === host)) return false
      for (const g of gems) g.setAttribute('aria-current', String(g.dataset.host === host))
      for (const p of panels) p.classList.toggle('is-open', p.dataset.host === host)
      return true
    }
    const reveal = (host, smooth) => {
      const panel = panels.find(p => p.dataset.host === host)
      const { top, bottom } = (panel.querySelector('.wo-panel-head') ?? panel).getBoundingClientRect()
      if (top >= 0 && bottom <= innerHeight) return
      panel.scrollIntoView({ block: 'start', behavior: smooth && !reduce.matches ? 'smooth' : 'auto' })
    }
    const fromHash = () => {
      // A search index can link the heading of a panel: #servers-<host>-title.
      const match = /^#servers-(.+?)(?:-title)?$/.exec(decodeURIComponent(location.hash))
      if (!match || !open(match[1])) return false
      wo.scrollIntoView({ block: 'start' })
      reveal(match[1], false)
      return true
    }
    if (!fromHash()) open(gems[0].dataset.host)
    wo.dataset.ready = ''
    addEventListener('hashchange', fromHash)
    wo.addEventListener('click', event => {
      const gem = event.target.closest('.wo-gem')
      if (gem) {
        event.preventDefault()
        open(gem.dataset.host)
        history.replaceState(null, '', `#servers-${gem.dataset.host}`)
        reveal(gem.dataset.host, true)
        return
      }
      const copy = event.target.closest('.wo-copy')
      if (!copy) return
      navigator.clipboard.writeText(copy.dataset.copy).then(
        () => {
          copy.textContent = 'Copied'
          setTimeout(() => (copy.textContent = 'Copy'), 1500)
        },
        () => {},
      )
    })
    if (navigator.clipboard) for (const copy of wo.querySelectorAll('.wo-copy')) copy.hidden = false
  }
})()
