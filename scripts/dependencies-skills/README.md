# Dependency skills

Keep vendored agent skills aligned with dependency versions in a pnpm workspace. The CLI writes skills to `.agents/skills/` and records their upstream tags and commits in `skills-lock.json`.

## Usage

Install the CLI’s dependencies with `pnpm install` from the directory containing its `package.json`. Run the CLI from the root of the workspace whose skills you want to manage, after installing that workspace’s dependencies with `pnpm install --frozen-lockfile`. Replace `/path/to/dependencies-skills` with the directory containing the CLI’s `index.mts`.

```sh
node /path/to/dependencies-skills/index.mts --help
node /path/to/dependencies-skills/index.mts check --config ./dependencies-skills.json
node /path/to/dependencies-skills/index.mts sync --config ./dependencies-skills.json
```

Both subcommands require `--config`, which accepts an absolute path or a path relative to the workspace root. Use `check` to report drift from the locked dependency versions. After updating a mapped dependency, run `sync` and commit the updated `.agents/skills/` files and `skills-lock.json` with the dependency change.

## Configuration

```json
{
  "projects": ["web"],
  "agent": "universal",
  "mappings": [
    { "dependency": "@example/ui", "name": "ui", "source": "example/ui" }
  ]
}
```

- `projects` lists pnpm package selectors. All selected packages that use a mapped dependency must resolve the same version.
- `mappings` lists the `dependency`, skill `name`, and GitHub `source` in `owner/repo` form. An optional `gitTag` must contain `{version}`, which expands to the locked dependency version.
- `agent` selects the Skills CLI target during staging and defaults to `universal`. The final skill files go under `.agents/skills/`. [Supported Skills agent IDs](https://github.com/vercel-labs/skills/blob/main/docs/agents.md)

## How this differs from `npx skills sync`

`npx skills sync` discovers skills shipped in installed dependencies and can install sources declared in the `skills` field of `package.json`. Bundled skills are linked from `node_modules` by default, so the linked files follow the installed package. [Skills CLI reference](https://github.com/vercel-labs/skills/blob/main/docs/commands.md#skills-sync)

This CLI maps a dependency to a skill in an upstream GitHub repository. It reads the dependency version from `pnpm-lock.yaml`, uses that version to select a Git tag, and vendors the skill from the corresponding commit. This covers skills that live in the upstream repository and follow the package’s releases. If an installed mapped package starts shipping skill files at `SKILL.md`, `skills/*/SKILL.md`, or `dist/skills/*/SKILL.md`, both `check` and `sync` report the package and paths so you can review the mapping.

## How sync resolves skills

Sync uses the configured `gitTag` pattern when present. Otherwise it tries a tag declared on a Git dependency if the tag points to the locked commit, then `v{version}`, then `{version}`. Sync stages the selected skills before updating `.agents/skills/` and `skills-lock.json`. If no matching tag exists or the selected tag lacks the skill, sync fails before replacing the installed files.

## Package checks

Run these commands from the CLI package directory.

```sh
pnpm lint
pnpm typecheck
```
