export const isWindowsPackedCI =
  process.platform === 'win32' &&
  process.env.GITHUB_ACTIONS === 'true' &&
  Boolean(process.env.DEPENDENCIES_SKILLS_TEST_TARBALL)

export function fixtureTimeout(timeout: number) {
  return isWindowsPackedCI ? Math.max(120_000, timeout * 2) : timeout
}
