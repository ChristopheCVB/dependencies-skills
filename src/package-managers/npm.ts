import { existsSync, lstatSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'
import { isRecord, readJsonObject } from '../config.js'
import { gitPinFromResolution, readLockedGitManifest } from '../sources/git.js'
import { exactPackageVersion, type ManagerAdapter, type Project } from '../project.js'
import { githubArchive, gitRepository } from '../sources/repository.js'

const registryAlias = /^npm:((?:@[\w.-]+\/)?[\w][\w.-]*)@/

function isGitSpecifier(specifier: string) {
  return (
    /^(?:git[+:]|ssh:|github:|git@)/i.test(specifier) ||
    /^https?:\/\/[^#]+\.git(?:#|$)/i.test(specifier) ||
    /^[\w-]+\/[\w.-]+(?:#.*)?$/.test(specifier)
  )
}

function* installLocations(project: Project, dependency: string) {
  for (let directory = project.relativePath; ; directory = posix.dirname(directory)) {
    if (posix.basename(directory) !== 'node_modules')
      yield posix.join(directory, 'node_modules', dependency)
    if (directory === '.') return
  }
}

export function createNpmAdapter(root: string, lockPath: string): ManagerAdapter {
  const { lockfileVersion, packages } = readJsonObject(lockPath)
  if ((lockfileVersion !== 2 && lockfileVersion !== 3) || !isRecord(packages)) {
    throw new Error(
      'Unsupported npm lockfile format. Expected lockfileVersion 2 or 3 with a packages object.',
    )
  }
  const lockedPackages = packages
  const gitManifests = new Map<string, ReturnType<typeof readLockedGitManifest>>()
  const installedLockPath = join(root, 'node_modules', '.package-lock.json')
  let installedPackages: unknown

  function lockedLocation(project: Project, dependency: string) {
    return [...installLocations(project, dependency)].find(location =>
      Object.hasOwn(lockedPackages, location),
    )
  }

  return {
    resolve(project, dependency) {
      const { name, group, specifier } = dependency
      const importer = lockedPackages[project.relativePath === '.' ? '' : project.relativePath]
      const declarations = isRecord(importer) ? importer[group] : undefined
      const location = lockedLocation(project, name)
      const entry = location === undefined ? undefined : lockedPackages[location]
      if (
        !isRecord(declarations) ||
        !Object.hasOwn(declarations, name) ||
        declarations[name] !== specifier ||
        !isRecord(entry)
      ) {
        throw new Error(
          `No matching locked version for ${name} in ${project.name}. Regenerate the npm lockfile with npm install.`,
        )
      }

      const { version, resolved, link } = entry
      const packageName =
        typeof entry.name === 'string' ? entry.name : (registryAlias.exec(specifier)?.[1] ?? name)
      if (
        !link &&
        (isGitSpecifier(specifier) ||
          (typeof resolved === 'string' && (isGitSpecifier(resolved) || githubArchive(resolved))))
      ) {
        const pin = typeof resolved === 'string' ? gitPinFromResolution(resolved) : undefined
        if (!pin) {
          throw new Error(
            `Unverifiable Git resolution for ${name} in ${project.name}. Regenerate the npm lockfile with a full Git commit pin.`,
          )
        }
        // npm may rewrite an HTTPS declaration to SSH. Reuse the requested transport
        // when it describes the same repository as the locked URL.
        const requestedRepository = gitRepository(specifier.split('#', 1)[0])
        const git =
          requestedRepository?.identity === pin.repository.identity
            ? { ...pin, repository: requestedRepository }
            : pin
        if (typeof version === 'string' && exactPackageVersion.test(version))
          return { version, packageName, git }

        const key = `${git.repository.identity}#${git.commit}`
        const manifest = gitManifests.get(key) ?? readLockedGitManifest(git)
        gitManifests.set(key, manifest)
        return { ...manifest, git }
      }

      if (/^https?:\/\//i.test(specifier)) {
        throw new Error(`Unsupported direct HTTP tarball for ${name} in ${project.name} (npm)`)
      }
      if (
        link ||
        typeof version !== 'string' ||
        !exactPackageVersion.test(version) ||
        (resolved !== undefined &&
          (typeof resolved !== 'string' || !/^https?:\/\//i.test(resolved)))
      ) {
        throw new Error(`${name} in ${project.name} has an unsupported npm resolution`)
      }
      return { version, packageName }
    },
    locateInstalled(project, { name }) {
      const locked = lockedLocation(project, name)
      for (const location of installLocations(project, name)) {
        const path = join(root, location)
        if (lstatSync(path, { throwIfNoEntry: false })) {
          if (!existsSync(join(path, 'package.json'))) {
            throw new Error(
              `Missing installed manifest for ${name} in ${project.name}. Reinstall dependencies from the lockfile.`,
            )
          }
          return path
        }
        // A missing locked nested install cannot be replaced by a farther hoisted copy.
        if (location === locked) return
      }
    },
    verifyInstalled(project, { name }, { git }, installedPath) {
      const location = relative(root, installedPath).split(sep).join('/')
      if (location !== lockedLocation(project, name)) {
        throw new Error(
          `Installed package for ${name} in ${project.name} is at a different location than the npm lockfile. Reinstall dependencies from the lockfile.`,
        )
      }
      if (!git || !existsSync(installedLockPath)) return

      installedPackages ??= readJsonObject(installedLockPath).packages
      const installed = isRecord(installedPackages) ? installedPackages[location] : undefined
      if (!isRecord(installed)) return
      const pin =
        typeof installed.resolved === 'string'
          ? gitPinFromResolution(installed.resolved)
          : undefined
      if (pin?.repository.identity !== git.repository.identity || pin.commit !== git.commit) {
        throw new Error(
          `Installed package for ${name} in ${project.name} does not match locked Git commit ${git.commit}. Reinstall dependencies from the lockfile.`,
        )
      }
    },
  }
}
