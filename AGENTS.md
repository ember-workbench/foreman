# Foreman

The plan and every decision behind it: [docs/plan.md](docs/plan.md). The decisions are in
[docs/adr/](docs/adr/). The protocol is in [docs/protocol.md](docs/protocol.md). The state of
the build is in [docs/progress.md](docs/progress.md). Change a decision only with the
maintainer's agreement, and record the change in the plan and in an ADR.

Every agent reads [docs/agents.md](docs/agents.md) first. The cloud coordinator also reads
[docs/remote.md](docs/remote.md).

## The gate

Use Node 24.

```bash
volta run --node 24.11.1 pnpm install   # or: pnpm install, when Node 24 is the default
volta run --node 24.11.1 pnpm gate
```

The `ruby` and `python` steps need Ruby 3.3 with `bundle install` in `ruby/foreman-*`, and
Python 3.11 or later with `pip install -e 'python/foreman-fastapi[test]'` first on `PATH`.

M0 writes `pnpm gate` and [docs/gate.md](docs/gate.md). CI runs `pnpm gate` and nothing else.

## Shared files

After M0, only the coordinator changes the shared root files: `package.json`,
`pnpm-workspace.yaml`, `pnpm-lock.yaml`, the `tsconfig*.json` files, `eslint.config.js`,
`vitest.config.ts`, the Prettier files, `.gitignore`, `.changeset/`, `.github/`, `scripts/`,
and the config of `test-app` and `docs-app`. A package agent that needs a change asks in its
report.

## Rules

- Write the test first, and see it fail. Then write the code.
- No suppression: no `@ts-ignore`, no `eslint-disable`, no skipped tests, no wider types.
- Each component has a harness in `@foreman-ts/test-support` on `ComponentHarness`, and Jig
  stories in `test-app/app/stories/<package>/`.
- Component, guide and demo tests use the harnesses and `@harnessed-ts/should` matchers.
- Components use Joinery components and tokens. State goes through Switchyard machines.
- Write all text in ASD-STE100 Simplified Technical English.
