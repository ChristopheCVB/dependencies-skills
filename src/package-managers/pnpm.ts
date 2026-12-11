import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'
import { isRecord, readJsonObject, stringArray } from '../config.js'
import { lockedGit, readLockedGitManifest, type LockedGit } from '../sources/git.js'
import type { DirectDependency, ManagerAdapter, Project } from '../project.js'
import { githubArchive, gitRepository } from '../sources/repository.js'

const registryAlias = /^npm:((?:@[\w.-]+\/)?[\w][\w.-]*)@/
const registryResolution = /^(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?)(?:\(.*\))?$/i

function readLock(path: string) {
  const documents = parseAllDocuments(readFileSync(path, 'utf8'))
  const lock = documents
    .map(document => {
      if (document.errors.length)
        throw new Error(`Invalid pnpm lockfile: ${document.errors[0].message}`)
      return document.toJS() as unknown
    })
    .findLast(value => isRecord(value) && Object.hasOwn(value, 'importers'))
  if (
    !isRecord(lock) ||
    (lock.lockfileVersion !== '9.0' && lock.lockfileVersion !== 9) ||
    !isRecord(lock.importers)
  ) {
    throw new Error(
      'Unsupported pnpm lockfile format. Expected lockfileVersion 9.0 with project importers.',
    )
  }
  return { importers: lock.importers, overrides: lock.overrides, packages: lock.packages }
}

function lockedEntry(
  importers: Record<string, unknown>,
  project: Project,
  dependency: DirectDependency,
) {
  const importer = importers[project.relativePath]
  const dependencies = isRecord(importer) ? importer[dependency.group] : undefined
  return isRecord(dependencies) && Object.hasOwn(dependencies, dependency.name)
    ? dependencies[dependency.name]
    : undefined
}

function gitPackage(
  reference: string,
  packages: unknown,
  project: Project,
  dependency: DirectDependency,
) {
  const unqualified = reference.split('(', 1)[0]
  const separator = unqualified.indexOf('@', 1)
  if (separator === -1) return
  const packageName = unqualified.slice(0, separator)
  const locator = unqualified.slice(separator + 1)
  const pkg = isRecord(packages) ? (packages[reference] ?? packages[unqualified]) : undefined
  const resolution = isRecord(pkg) && isRecord(pkg.resolution) ? pkg.resolution : undefined
  const tarball =
    typeof resolution?.tarball === 'string' ? githubArchive(resolution.tarball) : undefined
  const archiveKey = githubArchive(locator)
  const gitUrl = /^(?:git[+:]|ssh:|github:)/.test(locator)
  if (
    resolution?.type !== 'git' &&
    resolution?.gitHosted !== true &&
    !tarball &&
    !archiveKey &&
    !gitUrl
  )
    return

  const [repo, commit] = locator.split('#')
  const pin =
    resolution?.type === 'git' &&
    typeof resolution.repo === 'string' &&
    typeof resolution.commit === 'string'
      ? lockedGit(resolution.repo, resolution.commit)
      : tarball
  const keyPin = archiveKey ?? (commit && lockedGit(repo, commit))
  if (
    !pin ||
    !keyPin ||
    keyPin.repository.identity !== pin.repository.identity ||
    keyPin.commit !== pin.commit
  ) {
    throw new Error(
      `Unverifiable Git resolution for ${dependency.name} in ${project.name}. Regenerate the pnpm lockfile with a full Git commit pin.`,
    )
  }
  return {
    git: pin,
    packageName,
    version: isRecord(pkg) && typeof pkg.version === 'string' ? pkg.version : undefined,
  }
}

export function createPnpmAdapter(root: string, lockPath: string): ManagerAdapter {
  const { importers, overrides, packages } = readLock(lockPath)
  const gitManifests = new Map<string, ReturnType<typeof readLockedGitManifest>>()
  let installedLock: ReturnType<typeof readLock> | undefined

  const workspacePath = join(root, 'pnpm-workspace.yaml')
  const workspace: unknown = existsSync(workspacePath)
    ? parse(readFileSync(workspacePath, 'utf8'))
    : undefined
  if (isRecord(workspace) && workspace.packages !== undefined && !stringArray(workspace.packages)) {
    throw new Error('Expected a packages array in pnpm-workspace.yaml')
  }
  const workspacePatterns =
    isRecord(workspace) && stringArray(workspace.packages)
      ? workspace.packages
      : existsSync(workspacePath)
        ? ['**']
        : []
  const settings = readJsonObject(join(root, 'package.json')).pnpm
  const declaredOverrides =
    isRecord(workspace) && isRecord(workspace.overrides)
      ? workspace.overrides
      : isRecord(settings) && isRecord(settings.overrides)
        ? settings.overrides
        : {}

  return {
    workspacePatterns,
    resolve(project, dependency) {
      const { name, specifier } = dependency
      const entry = lockedEntry(importers, project, dependency)
      const override = Object.hasOwn(declaredOverrides, name) ? declaredOverrides[name] : undefined
      const request =
        typeof override === 'string' && isRecord(overrides) && overrides[name] === override
          ? override
          : specifier
      if (!isRecord(entry) || typeof entry.version !== 'string' || entry.specifier !== request) {
        throw new Error(
          `No matching locked version for ${name} in ${project.name}. Regenerate the pnpm lockfile with pnpm install.`,
        )
      }
      const git = gitPackage(entry.version, packages, project, dependency)
      if (git) {
        if (git.version) return { ...git, version: git.version }
        const requestedRepository = gitRepository(request.split('#', 1)[0])
        const pin =
          requestedRepository?.identity === git.git.repository.identity
            ? { ...git.git, repository: requestedRepository }
            : git.git
        const key = `${pin.repository.identity}#${pin.commit}`
        const manifest = gitManifests.get(key) ?? readLockedGitManifest(pin)
        gitManifests.set(key, manifest)
        if (git.packageName !== manifest.packageName) {
          throw new Error(
            `The pinned Git manifest for ${name} in ${project.name} identifies ${manifest.packageName}, expected ${git.packageName}. Regenerate the pnpm lockfile.`,
          )
        }
        return { ...git, ...manifest }
      }
      const [, alias] = registryAlias.exec(request) ?? []
      const packageName = alias ?? name
      const aliasPrefix = `${packageName}@`
      const reference =
        alias && entry.version.startsWith(aliasPrefix)
          ? entry.version.slice(aliasPrefix.length)
          : entry.version
      const [, version] = registryResolution.exec(reference) ?? []
      const pkg = isRecord(packages) && version ? packages[`${packageName}@${version}`] : undefined
      if (
        !version ||
        !isRecord(pkg) ||
        !isRecord(pkg.resolution) ||
        Object.hasOwn(pkg.resolution, 'directory') ||
        Object.hasOwn(pkg.resolution, 'repo') ||
        Object.hasOwn(pkg.resolution, 'type')
      ) {
        throw new Error(`${name} in ${project.name} has an unsupported pnpm resolution`)
      }
      return { version, packageName }
    },
    verifyInstalled(project, dependency, locked) {
      // The installed virtual-store lock records the selected importer's actual Git pin.
      if (!locked.git) return
      const nodeModules = join(root, 'node_modules')
      const modulesPath = join(nodeModules, '.modules.yaml')
      if (!existsSync(modulesPath)) return
      const modules: unknown = parse(readFileSync(modulesPath, 'utf8'))
      const virtualStore =
        isRecord(modules) && typeof modules.virtualStoreDir === 'string'
          ? modules.virtualStoreDir
          : '.pnpm'
      const statePath = join(
        isAbsolute(virtualStore) ? virtualStore : resolve(nodeModules, virtualStore),
        'lock.yaml',
      )
      if (!existsSync(statePath)) return

      installedLock ??= readLock(statePath)
      const entry = lockedEntry(installedLock.importers, project, dependency)
      let installedGit: LockedGit | undefined
      if (isRecord(entry) && typeof entry.version === 'string') {
        installedGit = gitPackage(entry.version, installedLock.packages, project, dependency)?.git
      }
      if (
        !installedGit ||
        installedGit.repository.identity !== locked.git.repository.identity ||
        installedGit.commit !== locked.git.commit
      ) {
        throw new Error(
          `Installed package for ${dependency.name} in ${project.name} does not match locked Git commit ${locked.git.commit}. Reinstall dependencies from the lockfile.`,
        )
      }
    },
  }
}
