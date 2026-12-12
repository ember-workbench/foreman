# The Ember Workbench footer

Each Workbench site has the same footer. The other parts of the family look (the bar, the hero,
the copy) are in https://ember-workbench.dev/BRAND.md. The footer has these parts:

- the gem and the name of the site, the licence, and the photo of the holder;
- the links of the site, in one fixed order (`ORDER` in `footer.mjs`);
- an optional notice, for the credits of ported work;
- the family rows: "Part of Ember Workbench", then the tools with their gems in three labelled
  rows, Libraries, Apps and Tooling, as the three sections of the Workbench page.

This folder is the source. Each Workbench repo has a copy at `scripts/workbench-footer/`, and its
own settings in `workbench-footer.json` at its root. `footer.mjs` tells the settings.

## A site that a script builds

When a script writes the pages (for example `scripts/build-site.mjs`), do not use an `html`
target: the next build writes over it. Let the script do the work:

1. Import `renderFooter` from `scripts/workbench-footer/footer.mjs`, and the family from
   `scripts/workbench-footer/family.json`.
2. Put the output of `renderFooter(config, family, { up, page })` in each page.
3. Copy `scripts/workbench-footer/footer.css` to `workbench-footer.css` in the output, and link it in
   the head of each page.

Keep `workbench-footer.json` with `"targets": []`, so that `--check` still finds a hand edit of
the copy.

## Prettier and lint

Add `scripts/workbench-footer/` and each written copy (`workbench-footer.css`, the `.gts`
component) to `.prettierignore` and to the lint ignores. A formatter that changes the copy of
the kit makes the lock fail. In a page, the footer has `<!-- prettier-ignore -->`, and `--check`
ignores the layout whitespace.

## Change the footer

1. Change a file in this folder: `family.json` (the tools), `footer.css` or `footer.mjs`.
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
