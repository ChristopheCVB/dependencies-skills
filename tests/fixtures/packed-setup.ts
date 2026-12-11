import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { spawnSync } from 'cross-spawn'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    tarball: string
  }
}

export default function setup(project: TestProject) {
  const supplied = process.env.DEPENDENCIES_SKILLS_TEST_TARBALL
  if (supplied !== undefined) {
    if (!isAbsolute(supplied) || !statSync(supplied).isFile()) {
      throw new Error(
        'DEPENDENCIES_SKILLS_TEST_TARBALL must be an absolute path to the tested tarball',
      )
    }
    project.provide('tarball', supplied)
    return
  }

  const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills packed test '))
  const cleanup = () => rmSync(temporary, { recursive: true, force: true })
  try {
    const { error, status, stdout, stderr } = spawnSync(
      'pnpm',
      ['pack', '--pack-destination', temporary],
      { cwd: project.config.root, encoding: 'utf8' },
    )
    if (error) throw error
    if (status !== 0) throw new Error(stdout + stderr)
    const tarballs = readdirSync(temporary).filter(file => file.endsWith('.tgz'))
    if (tarballs.length !== 1)
      throw new Error(`Expected one tarball from pnpm pack, received ${tarballs.length}`)
    project.provide('tarball', join(temporary, tarballs[0]))
  } catch (error) {
    cleanup()
    throw error
  }
  return cleanup
}
