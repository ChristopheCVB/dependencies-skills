export const releaseRepository = 'ChristopheCVB/dependencies-skills'
export const releaseWorkflow = '.github/workflows/release-please.yml'
export const bootstrapVersion = '1.0.0'
export const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function requireTaggedRelease({ sha, tag, version }) {
  if (!/^[0-9a-f]{40}$/.test(sha) || !stableVersion.test(version) || tag !== `v${version}`) {
    throw new Error('Expected a full release SHA and a matching stable release tag and version')
  }
}

export function requireTrustedWorkflow(env, event, ref) {
  if (env.GITHUB_REPOSITORY !== releaseRepository || env.GITHUB_EVENT_NAME !== event ||
    env.GITHUB_REF !== ref || env.GITHUB_WORKFLOW_REF !== `${releaseRepository}/${releaseWorkflow}@${ref}`) {
    throw new Error('Expected the trusted Release Please workflow in the package repository')
  }
}

export function requireTrustedPublish(env, release) {
  requireTaggedRelease(release)
  if (release.version === bootstrapVersion || release.version.startsWith('0.') ||
    env.RELEASE_BOOTSTRAP_REHEARSAL === 'true') {
    throw new Error('Trusted publishing is reserved for versions after the interactive v1.0.0 bootstrap')
  }
  if (env.GITHUB_SHA !== release.sha) {
    throw new Error('GitHub workflow SHA must match the tested release commit for npm provenance')
  }
  if (env.GITHUB_EVENT_NAME === 'push') requireTrustedWorkflow(env, 'push', 'refs/heads/main')
  else requireTrustedWorkflow(env, 'workflow_dispatch', `refs/tags/${release.tag}`)
}
