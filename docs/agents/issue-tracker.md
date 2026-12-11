# Issue tracker

Use the `gh` CLI for issues and specs in `ChristopheCVB/dependencies-skills`.
Confirm the target with `gh repo view --json nameWithOwner` before publishing.

- Publish a spec or ticket with `gh issue create`. Use `--body-file` for multiline bodies.
- Read a ticket with `gh issue view <number> --json number,title,body,labels,comments`.
- Find tickets with `gh issue list` and the relevant `--state` and `--label` filters.
- Use GitHub sub-issues for parent-child relationships and native issue dependencies
  for blockers. A ticket is ready to start when all its blockers are closed.
- Add or remove labels with `gh issue edit`. Post the resolution before closing
  a ticket with `gh issue close`.

**PRs as a request surface: no.**

For `wayfinder`, use an issue labeled `wayfinder:map` with child issues labeled
`wayfinder:<type>`. Claim a child with `gh issue edit <number> --add-assignee @me`.
