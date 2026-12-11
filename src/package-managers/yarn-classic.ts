import { existsSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import lockfile from '@yarnpkg/lockfile'
import { isRecord, readJsonObject } from '../config.js'
import { gitPinFromResolution, readLockedGitManifest } from '../sources/git.js'
import { githubArchive, gitRepository } from '../sources/repository.js'
import { exactPackageVersion, type ManagerAdapter } from '../project.js'

const registryAlias = /^npm:((?:@[\w.-]+\/)?[\w][\w.-]*)(?:@|$)/

function isGitRequest(request: string) {
  const [locator] = request.split('#', 1)
  return (
    /^(?:git[:+@]|ssh:|github:)/i.test(locator) ||
    /^https?:.*\.git$/i.test(locator) ||
    gitRepository(locator)?.github === true
  )
}

export function createYarnClassicAdapter(root: string, content: string): ManagerAdapter {
  let parsed: ReturnType<typeof lockfile.parse>
  try {
    parsed = lockfile.parse(content)
  } catch (error) {
    throw new Error('Invalid Yarn Classic lockfile. Regenerate yarn.lock with yarn install.', {
      cause: error,
    })
  }
  if (parsed.type !== 'success') {
    throw new Error('Resolve the merge conflicts in yarn.lock and run yarn install.')
  }

  const statePath = join(root, 'node_modules', '.yarn-integrity')
  let installedEntries: unknown

  return {
    resolve(project, { name, specifier }) {
      const descriptor = `${name}@${specifier}`
      const entry: unknown = Object.hasOwn(parsed.object, descriptor)
        ? parsed.object[descriptor]
        : undefined
      if (!isRecord(entry)) {
        throw new Error(
          `No matching locked version for ${name} in ${project.name}. Regenerate yarn.lock with yarn install.`,
        )
      }

      const { version, resolved } = entry
      const packageName =
        typeof entry.name === 'string' ? entry.name : (registryAlias.exec(specifier)?.[1] ?? name)
      const lockedAsGit =
        typeof resolved === 'string' && (isGitRequest(resolved) || githubArchive(resolved))
      if (isGitRequest(specifier) || lockedAsGit) {
        const requestedRepository = gitRepository(specifier.split('#', 1)[0])
        const pin = typeof resolved === 'string' ? gitPinFromResolution(resolved) : undefined
        const repository =
          pin && requestedRepository?.identity === pin.repository.identity
            ? requestedRepository
            : undefined
        if (!pin || (!lockedAsGit && !repository)) {
          throw new Error(
            `Unverifiable Git resolution for ${name} in ${project.name}. Regenerate yarn.lock with a full Git commit pin.`,
          )
        }
        const git = repository ? { ...pin, repository } : pin
        if (typeof version === 'string' && exactPackageVersion.test(version))
          return { version, packageName, git }
        return { ...readLockedGitManifest(git), git }
      }

      if (/^https?:\/\//i.test(specifier)) {
        throw new Error(
          `Unsupported direct HTTP tarball for ${name} in ${project.name} (Yarn Classic)`,
        )
      }
      if (
        typeof version !== 'string' ||
        !exactPackageVersion.test(version) ||
        typeof resolved !== 'string' ||
        !/^https?:\/\//i.test(resolved)
      ) {
        throw new Error(`${name} in ${project.name} has an unsupported Yarn Classic resolution`)
      }
      return { version, packageName }
    },
    locateInstalled(project, { name }) {
      for (let directory = project.path; ; directory = dirname(directory)) {
        const path = join(directory, 'node_modules', name)
        if (lstatSync(path, { throwIfNoEntry: false })) {
          if (!existsSync(join(path, 'package.json'))) {
            throw new Error(
              `Missing installed manifest for ${name} in ${project.name}. Reinstall dependencies from the lockfile.`,
            )
          }
          return path
        }
        if (directory === root) return
      }
    },
    verifyInstalled(project, { name, specifier }, { git }) {
      if (!git || !existsSync(statePath)) return

      try {
        installedEntries ??= readJsonObject(statePath).lockfileEntries
      } catch (error) {
        throw new Error(
          'Could not read the Yarn Classic install state. Reinstall dependencies from the lockfile.',
          { cause: error },
        )
      }
      const descriptor = `${name}@${specifier}`
      const resolved =
        isRecord(installedEntries) && Object.hasOwn(installedEntries, descriptor)
          ? installedEntries[descriptor]
          : undefined
      const installed = typeof resolved === 'string' ? gitPinFromResolution(resolved) : undefined
      if (
        installed?.repository.identity !== git.repository.identity ||
        installed.commit !== git.commit
      ) {
        throw new Error(
          `Installed package for ${name} in ${project.name} does not match locked Git commit ${git.commit}. Reinstall dependencies from the lockfile.`,
        )
      }
    },
  }
}
