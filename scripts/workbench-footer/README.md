# The Ember Workbench header, footer and page styles

Each Workbench site has the same header and the same footer, and its pages have the same look. This
folder is the source of these parts. https://github.com/joegaudet/joegaudet.github.io/blob/master/ember-workbench/BRAND.md
tells how a page uses them.

| File          | What it is                                                                      |
| ------------- | ------------------------------------------------------------------------------- |
| `footer.mjs`  | Writes the header and the footer. Its head comment tells all the settings.      |
| `family.json` | The tools of the footer: the name, the address and the kind of each one.        |
| `footer.css`  | The look of the header and the footer. Written as `workbench-footer.css`.       |
| `landing.css` | The classes of a landing page (`.wb-page`). Written as `workbench-landing.css`. |
| `card.mjs` | Renders the share image from the landing page: the gem, the name, the headline and the drawing. |
| `guide.css`   | The look of a guide. Written as `workbench-guide.css`.                          |

Each Workbench repo has a copy of this folder at `scripts/workbench-footer/`, and its own settings in
`workbench-footer.json` at its root. Do not edit a copy.

The **header** has a link to the Workbench page, the gem and the name of the tool, the links of the site
and the search. Below 860px the links are in a menu. The **footer** has:

- the gem and the name of the site, its links in one fixed order (`ORDER` in `footer.mjs`), and the search;
- all the tools with their gems: Libraries, Apps and Tooling;
- an optional notice, for the credits of ported work;
- the licence and the photo of the holder, the status page and the knowledge base.

Both search controls are links with `data-workbench-search`. The command palette
(`command-palette/boot.js`, which the hub adds to each page) opens on a click. With no script the link
goes to the Workbench page.

## Use the header and the page styles

Set `"header": true` in `workbench-footer.json`:

```json
{
  "slug": "jig",
  "header": true,
  "links": [
    ["Guide", "guide/"],
    ["Stories", "stories/"],
    ["GitHub", "https://github.com/joegaudet/jig"]
  ],
  "targets": [
    { "type": "html", "root": "docs/site", "pages": ["index.html"] },
    {
      "type": "gts",
      "file": "docs-app/app/components/workbench-footer.gts",
      "header": "docs-app/app/components/workbench-header.gts",
      "base": "https://ember-workbench.dev/jig/",
      "css": "docs-app/app/styles/workbench-footer.css"
    }
  ]
}
```

- **An `html` target** gets the header between two markers. The first time it takes the place of
  `<nav class="site-nav">`. The kit also writes `workbench-landing.css` next to the page. Link it
  yourself, before the `site.css` of the page:
  `<link rel="stylesheet" href="workbench-landing.css">`. Then put `class="wb-page"` on the element that
  holds the page, and set `--a` and `--at`, the colours of the tool.
- **A `gts` target** with `header` gets a header component. The kit also writes `workbench-guide.css`
  next to the `css` file. Load it after the styles of the guide, and set `--wb-tool` on `:root`.
- The header shows only the links that `HEADER` in `footer.mjs` names. The footer shows all of them.
- A page that is wider than 1040px sets `--wb-max` on `:root`, so the header and the footer have its
  width. `--wb-gutter` is the space at the sides.
- The kit loads no font. Load Mona Sans (400 to 600) and Geist Mono (400 to 500) in the page.

On the Workbench page, `"hub": true` leaves out the name of the tool, and `headerLinks` has the links of
the header. That page links `footer/landing.css` itself.

## A site that a script builds

When a script writes the pages (for example `scripts/build-site.mjs`), do not use an `html`
target: the next build writes over it. Let the script do the work:

1. Import `renderHeader` and `renderFooter` from `scripts/workbench-footer/footer.mjs`, and the family
   from `scripts/workbench-footer/family.json`.
2. Put the output of `renderHeader(config, family, { up, page })` and of
   `renderFooter(config, family, { up, page })` in each page.
3. Copy `footer.css` to `workbench-footer.css` and `landing.css` to `workbench-landing.css` in the output,
   and link both in the head of each page.

Keep `workbench-footer.json` with `"targets": []`, so that `--check` still finds a hand edit of
the copy.

## Prettier and lint

Add `scripts/workbench-footer/` and each written copy (`workbench-footer.css`,
`workbench-landing.css`, `workbench-guide.css`, the `.gts` components) to `.prettierignore` and to the lint ignores. A formatter that changes the copy of
the kit makes the lock fail. In a page, the footer has `<!-- prettier-ignore -->`, and `--check`
ignores the layout whitespace.

## Change the kit

1. Change a file in this folder: `family.json` (the tools), a style file or `footer.mjs`.
2. Run `node --test _tests/footer.test.mjs`.
3. Push to `master`.
4. In each Workbench repo, run `node scripts/workbench-footer/footer.mjs --from <this folder or its raw URL>`,
   then commit. The test of each repo (`--check`) fails until the copy is current.

## Add a tool

Add the tool to `family.json` in the order of the catalog on the Workbench page, and add its gem
to `ember-workbench/images/logos/<slug>.svg`. Then update each repo.

Each tool has a `kind`: `library`, `app` or `tooling`, the same as its `kind` in
`_tests/tools.mjs` (BRAND.md section 7 tells how to choose). The footer puts the tool in the row of
its kind. `footer.mjs` stops when a tool has no kind.
