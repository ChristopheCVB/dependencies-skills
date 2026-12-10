# Dependency skills

Keep vendored agent skills aligned with packages in a pnpm lockfile. The CLI
writes files to `.agents/skills/` and records provenance in `skills-lock.json`.

Run Node with TypeScript stripping and pnpm from the consumer workspace root.
Pass a configuration like [the example](examples/dependencies-skills.json).

```sh
node /path/to/scripts/skills.mts check --config ./dependencies-skills.json
node /path/to/scripts/skills.mts sync --config ./dependencies-skills.json
```
