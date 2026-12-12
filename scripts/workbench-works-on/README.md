# The Ember Workbench "Works on" rack

A Workbench tool with server packages shows them in a Works on rack, at the top of its
`#servers` section (or of the section that has the server packages as its subject). The rack has one gem for each host that a package plugs into: a framework,
a job runner, a store or a service. The gems are in labelled shelves. A gem opens the panel of
its host: the package, the registry and the version, the install command, a sample and links.
BRAND.md section 11 has the rules of the section.

This folder is the source. Each Workbench repo with server packages has a copy at
`scripts/workbench-works-on/`, and its own settings in `workbench-works-on.json` at its root.
`works-on.mjs` tells the settings.

| File           | Contents                                                                          |
| -------------- | --------------------------------------------------------------------------------- |
| `hosts.json`   | The hosts: the id, the name, the kind, the language, the glyph and the aliases.   |
| `works-on.mjs` | The renderer, the check, the copy of the kit and the registry check.              |
| `rack.css`     | The styles of the rack. Each site gets a copy as `workbench-works-on.css`.        |
| `rack.js`      | One panel at a time, the `#servers-<host>` links and Copy. The copy is `workbench-works-on.js`. |

A link to `#servers-<host>` opens the panel of that host. A link to the heading of a panel,
`#servers-<host>-title`, opens it too: a search index of the site (the Scribe palette) links the
heading.

The gem of each host is at `https://ember-workbench.dev/images/hosts/<id>.svg`.
`ember-workbench/_src/gems/build.mjs` draws them from `hosts.json`.

## Add the rack to a site

1. Write `workbench-works-on.json` at the root of the repo. Give each entry the folder of its
   package (`path`) and `"version": null`.
2. Put the two markers in the page, where the rack goes:

   ```html
   <!-- workbench-works-on: written by scripts/workbench-works-on/works-on.mjs; do not edit -->
   <!-- /workbench-works-on -->
   ```

3. Run `node scripts/workbench-works-on/works-on.mjs --from <this folder or its raw URL>`. It copies
   the kit and writes the rack.
4. Run `node scripts/workbench-works-on/works-on.mjs --registries`. It writes the version of each
   package, or null when the package is not released, and writes the rack again.
5. Add a test that runs `check()`, as the test of the footer does. Add
   `scripts/workbench-works-on/` and the two copies (`workbench-works-on.css` and
   `workbench-works-on.js`) to `.prettierignore` and to the lint ignores.

## Limits

- A snippet is plain text, in `<pre class="wo-snippet"><code class="language-x">`. A site that
  colours its code with Prism in the browser colours it too. A site that colours its code when it
  builds (Shiki) leaves `snippet` out, because `--check` compares the page with the plain text.
- The install command wraps at the end of its box. Copy copies it whole.

## Release a package

After a release, run `node scripts/workbench-works-on/works-on.mjs --registries` in the repo, then
commit. A 0.0.0 claim stub and a Go pseudo-version are not releases, so the rack keeps
"Next release" for them.

## Change the kit

1. Change a file in this folder.
2. Run `node --test _tests/works-on.test.mjs`. After a change to `hosts.json`, also run
   `node build.mjs` in `ember-workbench/_src/gems/` (and `monograms.py` for a new monogram).
3. Push to `master`.
4. In each repo with a rack, run `node scripts/workbench-works-on/works-on.mjs --from <this folder or its raw URL>`,
   then commit. The test of each repo (`--check`) fails until the copy is current.

## Add a host

Add the host to `hosts.json`: an id, the name, the kind (one of `kinds`), the language of a
framework, the two colours of its tile and the aliases that the command palette finds. A framework
or a runtime has a two-letter `monogram`. Then build the gems, and update each repo.
