# Release the CLI

[Release Please](workflows/release-please.yml) uses Conventional Commits to open
version and changelog PRs against `main`. Its Node strategy starts at `1.0.0`
and creates tags such as `v1.0.0`. The **release-please** job creates releases
and starts their artifact verification. The separate **release-pr** job
opens or updates the next PR. Retry that job independently if PR maintenance
fails. Under **Settings → Actions → General**, allow
GitHub Actions to create pull requests. A maintainer can approve the CI run if
GitHub requests approval for the bot-created release PR.
[GitHub Actions event and approval behavior](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)

## Rehearse the bootstrap

After the workflow is on the default branch, run **Release Please** from the
Actions tab with **Run workflow**. Choose `bootstrap-rehearsal`, select a
branch with package version `1.0.0`, and leave both recovery IDs empty.
This calls release CI on the selected SHA and creates a
runner-local `v1.0.0` tag wherever CI needs to check it. The run exercises the
frozen install, checks, tag validation, one pack, and the full packed CLI
matrix. Its summary links the tested rehearsal artifact. The dispatch neither
runs Release Please nor publishes to npm.

To rehearse locally, use a clean disposable clone of the candidate commit with
Node and pnpm installed via `mise install`. Then run the same scripts:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
DEPENDENCIES_SKILLS_TEST_SOURCE_ONLY=1 pnpm test test/cli.test.ts test/publish-npm.test.ts test/recover-release.test.ts

release_dir="$(mktemp -d)"
export RELEASE_SHA="$(git rev-parse HEAD)"
export RELEASE_VERSION=1.0.0 RELEASE_TAG=v1.0.0 RELEASE_BOOTSTRAP_REHEARSAL=true
node scripts/release-artifact.mjs pack "$release_dir"
DEPENDENCIES_SKILLS_TEST_TARBALL="$release_dir/dependencies-skills-1.0.0.tgz" pnpm test
node scripts/smoke-npm.mjs 1.0.0 "$release_dir/dependencies-skills-1.0.0.tgz"
rm -r "$release_dir"
```

## Publish 1.0.0 interactively

1. Merge the Release Please PR for `1.0.0`. In the resulting push run, wait for
   the full matrix to pass. The bootstrap job summary records the actual tag,
   SHA, run and Actions artifact ID, SHA-512 SRI, and publish command.
2. Download that artifact while it is available. Fetch the GitHub tag and
   check out the SHA from the summary. Set `RELEASE_TAG=v1.0.0`,
   `RELEASE_VERSION=1.0.0`, `RELEASE_SHA` to the recorded commit, and
   `RELEASE_INTEGRITY` to the SRI from the run summary. Export those variables
   for the verification scripts. Set `artifact_dir` to the directory containing
   the downloaded tarball and `artifact.json`, then run:

   ```sh
   node scripts/release-artifact.mjs verify "$artifact_dir"
   ```

3. With the verified artifact in the current directory, the npm package owner
   signs in to npm with their personal account and completes interactive 2FA:

   ```sh
   npm publish ./dependencies-skills-1.0.0.tgz --access public --tag latest --registry https://registry.npmjs.org
   ```

4. From the tagged source checkout, use the same release coordinates to verify
   the public registry and run the explicit registry version in an isolated npm
   consumer:

   ```sh
   node scripts/publish-npm.mjs verify "$artifact_dir"
   node scripts/smoke-npm.mjs 1.0.0
   ```

   Record the GitHub tag, commit, Actions run and artifact ID, SRI, and verified
   npm version and `latest` tag. The smoke check runs `--version` and
   `check` → `sync` → `check` against a real installed npm dependency.

## Enable npm trusted publishing

Wait until the first post-bootstrap Release Please PR is ready to merge. In the
npm package's **Settings → Trusted publishing**, add a GitHub Actions trusted
publisher. Enter owner `ChristopheCVB`, repository `dependencies-skills`, and
workflow filename `release-please.yml`. Leave the environment field empty and
allow direct `npm publish`. Registration requires package write access and
npm account 2FA. [npm trusted publishing setup](https://docs.npmjs.com/trusted-publishers/)

After registering trust, set the Actions repository variable
`NPM_TRUSTED_PUBLISHING_ENABLED` to `true` and merge the ready PR. Complete a
successful OIDC publish within **two days of registering**. Delete and recreate
an expired trust configuration before retrying.
[npm trusted publisher expiry](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)

The Release Please push workflow can publish once the pack and matrix pass,
the trust variable is enabled, and its GitHub workflow SHA matches the tested
release commit. npm uses that workflow SHA in the provenance statement. The
publisher downloads the exact Actions artifact by ID and verifies it against
the release SHA, tag, version and SRI. Verify the npm package's
provenance and the successful **verify-npm** job after the first trusted
publish. That job rechecks the registry version, `dist-tags.latest` and
`dist.integrity`, then runs the clean npx smoke check.

## Recover publication from a release tag

If the original push workflow SHA differs from the release commit, look up
the original run ID and tarball artifact ID in the **record-tested-artifact**
job summary after the run completes. Dispatch this workflow on the real
release tag. Use the same recovery when an already tested release could not
publish because the trust variable was disabled.

```sh
gh workflow run release-please.yml --ref vX.Y.Z \
  -f mode=recover-publish -f run-id=ORIGINAL_RUN_ID -f artifact-id=TARBALL_ARTIFACT_ID
```

The tag dispatch recovers the original tested tarball. It downloads the
verification receipt created after the original pack and matrix passed, checks
that the workflow and both artifacts belong to the original repository run,
and matches the receipt and tarball digest to the tag's commit. The npm
publisher uses the verified tag SHA for provenance. Use this mode for releases
after `v1.0.0`. Bootstrap uses the interactive steps above.
[GitHub CLI tag dispatch](https://cli.github.com/manual/gh_workflow_run)

## Retry a failed release job

For a failed **pack** or **Packed CLI** matrix job, use **Re-run failed jobs**
in the original **Release Please** push run. Successful upstream jobs are
reused. If pack succeeds and a matrix job fails, the retry uses the successful
pack's tarball by artifact ID. If pack itself fails, its retry produces the
artifact that the matrix must test. Once the matrix and **record-tested-artifact**
pass, use the tag recovery flow if the original workflow SHA differs.

For a failed **publish-npm** or **verify-npm** job, re-run the failed jobs
from the push or recovery run that attempted publication. GitHub retains the
successful CI outputs, so the failed jobs download and check the same artifact
by ID. Re-running the entire push workflow calls Release Please again and can
lose the release-created outputs.
Preserve the downloaded verified artifact and its metadata for records before
Actions artifact retention expires.
[GitHub job reruns](https://docs.github.com/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)

The publisher checks the exact registry version before publishing. If that
version already exists, it requires the same integrity. If npm reports an
ambiguous failure, the publisher reads back the registry before a maintainer
retries. A different integrity or a newer `latest` fails the workflow without
moving the dist-tag. If the artifact is unavailable, the original run cannot
repeat publication with the same verified bytes.
