# Dependency skills

Vendor a skill at the version or Git commit selected for a direct dependency
in your project's lockfile. Run the CLI from the project root on Node 22.20.0
or later with Git available and your dependencies installed.

```sh
npx dependencies-skills --help
npx dependencies-skills --version
npx dependencies-skills check
npx dependencies-skills sync
```

Commit the updated `.agents/skills/` files and `skills-lock.json` alongside
the dependency change. `check` leaves the project untouched. It exits with
`0` when skills are current, `1` for detected drift, and `2` for usage or
verification errors. `sync` exits with `0` after verification and `2` on
failure.

## How this differs from Vercel Skills

- **Skills bundled with dependencies.** With a `node_modules` install, use
  `npx skills sync` after installing dependencies. Vercel Skills discovers
  `SKILL.md`, `skills/*/SKILL.md`, and `dist/skills/*/SKILL.md` in installed
  packages without extra configuration. Use `npx skills sync --recursive` for
  dependencies declared in workspaces. When migrating a bundled skill, remove
  its mapping from `dependencies-skills.json`, its vendored copy, and its
  `skills-lock.json` entry before syncing.
  [Vercel sync reference](https://github.com/vercel-labs/skills/blob/v1.12.2/docs/commands.md#skills-sync)
- **Skills fetched from Git.** Vercel Skills accepts an explicit tag or commit,
  for example `npx skills add example/ui@v1.2.3 --skill ui`. You maintain that
  pin independently of the dependency lockfile. With `dependencies-skills`,
  the mapping uses the exact locked commit for a skill in the Git dependency's
  own repository, or resolves a tag from the locked dependency version for
  registry packages and separate repositories.
  [Vercel source formats](https://github.com/vercel-labs/skills/blob/v1.12.2/docs/commands.md#source-formats)
- **Verification.** Vercel's `skills sync --frozen-lockfile` verifies bundled
  skills against `skills-lock.json`. It can pass when the installed package
  matches the skills lockfile but disagrees with the package-manager lockfile,
  and it can restore a missing skill copy. The read-only
  `dependencies-skills check` verifies that the installed dependency agrees
  with the package-manager lockfile and reports drift in the vendored skill or
  its lock entry against the dependency-selected revision.
  [Vercel frozen sync reference](https://github.com/vercel-labs/skills/blob/v1.12.2/docs/commands.md#skills-sync)

## Configuration

Create [`dependencies-skills.json`](examples/dependencies-skills.json) in the
project root. Both commands accept `--config` with an absolute or root-relative
path.

- `projects` contains exact workspace names or root-relative paths. Use `.`
  for the root package. Selected projects that declare the mapped dependency
  must agree on its locked version. If `source` is omitted or matches one of
  the locked Git repositories, they must also agree on the repository and commit.
- Each entry in `mappings` provides the direct `dependency` and skill `name`.
  Specify `source` as a GitHub `owner/repo` or a Git URL. Omit `source` to use
  a Git dependency's locked repository.
- A skill in the dependency's locked Git repository uses the exact locked
  commit. If provided, `gitTag` must resolve to that commit, including for
  annotated tags. Skills mapped from registry dependencies or separate
  repositories use a version tag, trying `v{version}` and then `{version}`
  unless `gitTag` supplies a pattern. Each pattern must contain `{version}`.
- `agent` selects the Skills CLI target during staging and defaults to
  `universal`. The final vendored files use the canonical Skills content under
  `.agents/skills/`.
- The config and each mapping accept only the keys listed above.

The CLI selects the package manager from `--package-manager`, then the root
`packageManager` declaration. Without either, it requires lockfiles for exactly
one supported package manager.
This version supports pnpm registry resolutions and full Git pins with lockfile
version 9.0, including root packages and workspaces, tested with pnpm 12.30.1.
GitHub codeload archive locks and generic Git locks are supported. Install first
with `pnpm install --frozen-lockfile`. Missing or mismatched required packages
fail verification. Omitted optional packages are reported separately. If a
Git dependency's version is missing from the lockfile, the CLI reads it from
the locked commit in a temporary Git repository outside the workspace.

npm supports registry packages (including aliases) and full Git pins in
`package-lock.json` or `npm-shrinkwrap.json` with lockfile version 2 or 3.
When both are present, npm shrinkwrap takes precedence. Run `npm ci` before
checking or syncing. CI uses npm 10.9.3 to exercise root, hoisted workspace,
and nested workspace installs with both lockfile versions.
[Package-lock format](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/)

Yarn Classic supports registry packages and full Git pins with v1 `yarn.lock`
and a `node_modules` install. The CLI resolves the selected root or workspace
manifest's direct descriptors, including grouped lock entries, and can inspect
packages linked into `node_modules`. Run `yarn install --frozen-lockfile`
before checking or syncing. When Classic install state is available, the CLI
compares the recorded Git source and commit with the lockfile. The packed CLI
fixtures use Yarn 1.22.22.

npm and Yarn Classic reject direct HTTP tarball URLs that lack a recognized
full Git pin.

Yarn 4 supports registry dependencies and full Git pins with either Plug’n’Play
or `node-modules`, including ZIP-backed and unplugged packages with Plug’n’Play.
The supported Yarn 4 lockfile metadata versions are 8 through 10. Run
`yarn install --immutable` before checking or syncing. The packed CLI fixtures
exercise both linkers with Yarn 4.19.0.

Bun registry and Git dependencies support text `bun.lock` formats 0 through
3, including hoisted and isolated installs. Run `bun install --frozen-lockfile`
before checking or syncing. Migrate legacy `bun.lockb` projects to the text
lockfile first. [Bun lockfile documentation](https://bun.com/docs/pm/lockfile)

For generic Git resolutions, the CLI reads the package manifest at the full
locked commit. For GitHub archive resolutions with integrity, it verifies the
compressed REST tarball and reads its commit and root package manifest.
Short GitHub pins without archive integrity need a full commit in the selected
project's dependency declaration for the same repository and prefix. An
override can invalidate that declaration as evidence. To update an unverifiable
lock, declare the full commit or regenerate the lock with a Bun version that
records GitHub archive integrity.

## Development

Run `mise install` to install the minimum Node version and pnpm pin from
`package.json`, along with the Bun version in `mise.toml`. CI uses the same
configuration and selects a Node version for each packed CLI matrix job.
Set `DEPENDENCIES_SKILLS_TEST_BUN` to test with a specific Bun executable.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm pack
```

Run `pnpm lint:fix` to apply lint fixes and `pnpm format` to format JavaScript
and TypeScript files.

Run `pnpm test:source` for the local CLI tests or
`pnpm test:e2e` for the packed CLI tests.

`pnpm pack` compiles the TypeScript CLI and packages the compiled executable,
runtime files, documentation, and MIT license.

### Tested release artifact

[Reusable CI](.github/workflows/ci.yml) runs a frozen install, lint, a formatting
check, type checking, and source tests before running `pnpm pack`. For a tagged
release, CI verifies that the tag matches the package version and points to
the workflow commit.

Each matrix job downloads the tarball by artifact ID and uses GitHub's
artifact digest verification before running the packed CLI via `npx` in
temporary consumer workspaces. The matrix covers Node 22.20.0 and
current Node 22, 24, and 26 releases on Linux, macOS, and native Windows.
Consumer fixtures use pnpm 12.30.1, npm 10.9.3, Yarn Classic 1.22.22,
Yarn 4.19.0 with both linkers, and Bun 1.4.4.

### Publishing

After Release Please creates a tag, run **Release to npm** on that tag. For
example, run `gh workflow run release.yml --ref v1.0.1`. The workflow publishes
the tested tarball after CI passes.
