#!/usr/bin/env bash
# Ships Foreman: the release of feat/joe/foreman-v1, then the Workbench site. Run it in your
# own terminal tab (npm asks for 2FA). Copy it to ~/dev/ship-foreman.sh.
#
#   ship-foreman.sh [--dry-run]
#
#   --dry-run    show the commands, and run none of them
#
# 0. The release check (scripts/release-check.mjs, ADR 0190) stops the run while a published
#    package needs the vendor link of Dovetail. A dry run only shows the problems.
# 1. The oss-release skill merges the PR of feat/joe/foreman-v1 and releases the packages.
# 2. The open PRs of feat/joe/foreman in the site repo and the Jig repo are merged (the gem, the
#    Workbench card and the link to the Foreman stories).
# 3. release-workbench.sh brings joegaudet.com up to date, with no new release.
#
# Run scripts/setup-foreman.sh one time before the first ship.
set -euo pipefail
export GH_PAGER=cat PAGER=cat

FOREMAN=${FOREMAN_DIR:-$HOME/dev/foreman}
DRY=""

while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1;36m=== %s\033[0m\n' "$*"; }
# Runs a command line, or only shows it in a dry run.
run() {
  echo "+ $1"
  [ -n "$DRY" ] || bash -c "$1"
}

say "Release check"
echo "+ node $FOREMAN/scripts/release-check.mjs $FOREMAN"
if ! node "$FOREMAN/scripts/release-check.mjs" "$FOREMAN"; then
  [ -n "$DRY" ] || exit 1
  echo "! a real run stops here"
fi
# The PRs of the site repo and the Jig repo belong to joegaudet, not the active gh account.
if [ -z "$DRY" ]; then
  GH_TOKEN=$(gh auth token --user joegaudet)
  export GH_TOKEN
fi

say "Release Foreman"
run "cd $FOREMAN && bash ~/.claude/skills/oss-release/release.sh --merge feat/joe/foreman-v1"

say "Merge the Workbench PRs"
for repo in joegaudet/joegaudet.github.io ember-workbench/jig; do
  # Merge only a PR that is open. The site PR (joegaudet.github.io#31) merged before the first
  # release, and `gh pr ready` stops the script on a merged PR.
  state=OPEN
  echo "+ gh pr view feat/joe/foreman --repo $repo --json state -q .state"
  [ -n "$DRY" ] || state=$(gh pr view feat/joe/foreman --repo "$repo" --json state -q .state)
  if [ "$state" != OPEN ]; then
    echo "- the PR of feat/joe/foreman in $repo is $state: nothing to merge"
    continue
  fi
  # The PRs are drafts: mark them ready first.
  run "gh pr ready feat/joe/foreman --repo $repo"
  run "gh pr merge feat/joe/foreman --repo $repo --squash --delete-branch"
done

say "Update joegaudet.com"
run "bash ~/.claude/skills/release-workbench/release-workbench.sh --no-release"
