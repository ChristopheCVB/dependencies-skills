# Release the CLI

[Release Please](workflows/release-please.yml) opens a version and changelog PR
on pushes to `main`. Merging that PR creates the GitHub release and its
`vX.Y.Z` tag.

[Release to npm](workflows/release.yml) runs on published GitHub releases or
when manually dispatched on a release tag. Releases created by Release Please
with the built-in GitHub token require a manual dispatch. Select the tag in
Actions, or run `gh workflow run release.yml --ref vX.Y.Z`.
[GitHub workflow trigger behavior](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)

The release workflow verifies that the tag matches the package version and
commit, then runs the packed CLI matrix. For releases after `v1.0.0`, the
publish job downloads the tarball from that run by artifact ID, checks its
SHA-512 digest, and uploads it to npm using trusted publishing.

## First release

1. Merge the `1.0.0` release PR and run **Release to npm** on the `v1.0.0` tag.
2. After CI passes, download its artifact and extract
   `dependencies-skills-1.0.0.tgz`. Publish it while signed in as the npm package
   owner and complete interactive 2FA.

   ```sh
   npm publish ./dependencies-skills-1.0.0.tgz --access public --ignore-scripts
   ```

3. In the npm package settings, add a GitHub Actions trusted publisher for
   owner `ChristopheCVB`, repository `dependencies-skills`, and workflow
   filename `release.yml`. Leave the environment field empty and allow direct
   publishing. [npm trusted publishing setup](https://docs.npmjs.com/trusted-publishers/)

To check the registry after publishing, run
`node scripts/smoke-npm.mjs <version>`.
