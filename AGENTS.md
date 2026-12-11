# AGENTS.md

## Project overview

`dependencies-skills` keeps a consuming repository's vendored agent skills
aligned with its direct dependencies. The package-manager lockfile selects
the dependency version or Git commit. The skills lockfile records the skill
revision installed in the consuming repository. Use [GLOSSARY.md](GLOSSARY.md)
for domain terminology.

## Commands

| Command | Purpose |
| --- | --- |
| `npx dependencies-skills --help` | Show available commands and options |
| `npx dependencies-skills check` | Report skill drift without editing the consuming repository |
| `npx dependencies-skills sync` | Update drifted skill files and their skills lockfile entries |

Both commands support `--config` and `--package-manager`. Exit status is `0`
on success, `1` when `check` finds drift, and `2` for usage or verification
errors. See the [README](README.md) for the configuration and supported lock formats.

## Repository layout

```text
src/
  cli.ts              Executable entry and dependency-to-skill workflow
  commands.ts         Argument parsing, command routing, help, and version
  config.ts           Configuration schema and package-manager selection
  project.ts          Project selection, direct dependencies, and adapter contract
  installed.ts        Installed package lookup and bundled skill discovery
  package-managers/   Lockfile adapters and package-manager-specific install checks
  sources/            Git repository identity, commit pins, and tag resolution
  skills-store.ts     Drift detection, staged updates, and skills lockfile writes
tests/
  integration/        CLI contract tests
  e2e/                Packed CLI tests
  fixtures/           Shared helpers and tarball setup
vitest.config.mts     Vitest project definitions
docs/agents/          Issue tracker, triage, and domain documentation conventions
```

## Behavior to preserve

- Resolve the direct dependency in each selected project that declares it.
  Verify version agreement and, when the skill follows the dependency's Git
  repository, repository and commit agreement.
- Treat the package-manager lockfile as the source for dependency selection.
  Verify installed packages against it and distinguish omitted optional
  dependencies from missing required installs.
- Keep `check` read-only. In `sync`, stage all replacements before writing
  and preserve entries for unrelated skills in the shared skills lockfile.
- Keep the `dependencies-skills` npm command wired to `dist/cli.js`.

## Development and testing

Use the Node and package-manager versions declared in `package.json`, with
Bun from `mise.toml` for the Bun fixtures. Install with
`pnpm install --frozen-lockfile`. Run `pnpm lint`, `pnpm format:check`, and
`pnpm typecheck` to check the source, tests, and TypeScript tooling
configuration. Apply lint fixes with `pnpm lint:fix` and format with
`pnpm format`. `pnpm build`
compiles the runtime source from `src/` into `dist/`. Run the local executable
with `node dist/cli.js --help` after building.

| Command | Coverage |
| --- | --- |
| `pnpm test` | Both Vitest projects |
| `pnpm test:source` | Local build and CLI contract |
| `pnpm test:e2e` | Installed npm tarball across package-manager fixtures |

Place focused unit tests in `tests/unit/`, cross-module tests in
`tests/integration/`, and packed-executable tests in `tests/e2e/`.
The shared CLI contract in `tests/integration/cli.test.ts` runs in both Vitest
projects.
Put regression cases in an existing suite when they share its fixture, and
assert observable behavior such as exit codes, skill files, or lock entries.

The e2e project packs locally by default. In CI,
`DEPENDENCIES_SKILLS_TEST_TARBALL` points to the exact downloaded artifact.
Keep package-manager and Git fixtures isolated in temporary directories.

## Releases

Use the [publishing instructions](README.md#publishing) to run **Release to
npm** on a release tag. The matrix and publish job download the same tarball by
artifact ID and GitHub verifies its digest.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default Matt Pocock triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

This repository uses a single-context layout. See `docs/agents/domain.md`.
