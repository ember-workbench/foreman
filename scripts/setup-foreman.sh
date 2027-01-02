#!/usr/bin/env bash
# Sets up npm for the first release of Foreman. Run it one time, in your own terminal tab
# (npm asks for 2FA). Safe to run again: each step skips the work that is already done.
#
#   scripts/setup-foreman.sh [--dry-run]
#
#   --dry-run    show the commands, and run none of them
#
# 1. Make sure that you are logged in to npm and that the npm org `foreman-ts` exists. npm has
#    no command that makes an org, so the script stops and gives you the page to do it.
# 2. Set trust with the release kit (../release-kit/tools/trust.mjs) on each public package that
#    is on npm: GitHub Actions in ember-workbench/foreman, with release.yml. trust.mjs also prints the
#    forms for the trusted publishers of the gems and of the PyPI package.
# 3. Claim each public package that is not on npm with ../release-kit/tools/claim.mjs: a 0.0.0
#    stub, trust, and "Require 2FA and disallow tokens". npm cannot trust a name that is not on
#    npm. The tag release then publishes the first real version through OIDC. A new trust
#    setting expires after 2 days with no publish, so push the release tag within 2 days.
# 4. Show the settings of the repository that the site needs.
#
# The kit scripts need npm 11.15.0 or later (npm install -g npm@latest).
#
# This script does not publish, tag or merge.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
# Install dependencies in the adjacent release-kit checkout before running this script.
cd "$ROOT"
REPO=ember-workbench/foreman
ORG=foreman-ts
DRY=""

while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1;36m=== %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
# Runs a command, or only shows it in a dry run.
run() {
  echo "+ $*"
  [ -n "$DRY" ] || "$@"
}

# The names of the public packages, from packages/*/package.json.
packages() {
  node -e '
    const { readdirSync, readFileSync, existsSync } = require("node:fs")
    const dir = process.argv[1]
    const names = readdirSync(dir)
      .map(name => `${dir}/${name}/package.json`)
      .filter(file => existsSync(file))
      .map(file => JSON.parse(readFileSync(file, "utf8")))
      .filter(pkg => pkg.private !== true)
      .map(pkg => pkg.name)
      .sort()
    console.log(names.join("\n"))
  ' "$ROOT/packages"
}

say "npm login and the org $ORG"
run npm whoami
if [ -z "$DRY" ]; then
  npm org ls "$ORG" >/dev/null 2>&1 ||
    die "the npm org $ORG does not exist. Make it at https://www.npmjs.com/org/create, then run this script again."
else
  echo "+ npm org ls $ORG"
fi

say "Trusted publishing on npm, PyPI and RubyGems ($REPO, .github/workflows/release.yml)"
# Not piped: npm asks for 2FA on the TTY. A package that the kit trusted before can fail with
# E409 (already trusted), so a failure does not stop the script.
run node ../release-kit/tools/trust.mjs --yes ||
  echo "- trust.mjs failed for a package (E409 above means that it is already trusted)"

say "Claim each name that is not on npm"
for name in $(packages); do
  if [ -z "$DRY" ] && npm view "$name" name >/dev/null 2>&1; then
    echo "- $name is on npm"
    continue
  fi
  run node ../release-kit/tools/claim.mjs "$name" --yes
done

say "The site"
echo "- Set the Pages source to GitHub Actions: https://github.com/$REPO/settings/pages"
