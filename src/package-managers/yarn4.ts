import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { isRecord } from '../config.js'
import { lockedGit, readLockedGitManifest } from '../sources/git.js'
import {
  exactPackageVersion,
  type DirectDependency,
  type InstalledPackage,
  type LockedDependency,
  type ManagerAdapter,
  type Project,
} from '../project.js'
import { gitRepository } from '../sources/repository.js'

const supportedVersions = [8, 9, 10]
const resolutionPattern =
  /^(?:(?<issuer>(?:@[^/@]+\/)?[^/@]+)(?:@(?<issuerReference>[^/]+))?\/)?(?<name>(?:@[^/@]+\/)?[^/@]+)(?:@(?<request>[^/]+))?$/

function parseLocator(locator: string) {
  const separator = locator.indexOf('@', 1)
  if (separator <= 0) return
  return { packageName: locator.slice(0, separator), reference: locator.slice(separator + 1) }
}

function normalizeRange(range: string) {
  return /^[a-z][a-z+.-]*:|^git@|^github\.com\//i.test(range) ||
    gitRepository(range.split('#', 1)[0])
    ? range
    : `npm:${range}`
}

function resolvePackage(
  entry: Record<string, unknown>,
  project: Project,
  dependency: DirectDependency,
): LockedDependency {
  const locator = typeof entry.resolution === 'string' ? parseLocator(entry.resolution) : undefined
  const unsupported = () =>
    new Error(`${dependency.name} in ${project.name} has an unsupported Yarn 4 resolution`)
  if (!locator) throw unsupported()

  const { packageName, reference } = locator
  if (reference.startsWith('npm:')) {
    const version = reference.slice(4).split('::', 1)[0]
    if (!exactPackageVersion.test(version) || entry.version !== version) throw unsupported()
    return { packageName, version }
  }

  const [repo, fragment, extra] = reference.split('#')
  const repository = gitRepository(repo)
  if (
    !repository ||
    (!repository.github && !/^(?:git[:+@]|ssh:)/.test(repo) && !/^https?:.*\.git$/.test(repo))
  )
    throw unsupported()
  const parameters = new URLSearchParams(fragment)
  const commits = parameters.getAll('commit')
  const git = extra === undefined && commits.length === 1 ? lockedGit(repo, commits[0]) : undefined
  if (!git) {
    throw new Error(
      `Unverifiable Git resolution for ${dependency.name} in ${project.name}. Regenerate yarn.lock with a full Git commit pin.`,
    )
  }
  if (typeof entry.version === 'string' && exactPackageVersion.test(entry.version))
    return { git, packageName, version: entry.version }

  if (parameters.has('workspace')) {
    throw new Error(
      `Missing locked package version for ${dependency.name} in ${project.name}. Regenerate yarn.lock with yarn install.`,
    )
  }
  const manifest = readLockedGitManifest(git)
  if (manifest.packageName !== packageName) {
    throw new Error(
      `The pinned Git manifest for ${dependency.name} in ${project.name} identifies ${manifest.packageName}, expected ${packageName}. Regenerate yarn.lock.`,
    )
  }
  return { ...manifest, git }
}

interface PnpInspection extends InstalledPackage {
  locator: string | null
}

type VerifyGitIdentity = (
  project: Project,
  dependency: DirectDependency,
  locked: LockedDependency,
  installedLocator: unknown,
) => void

function pnpInspector(
  root: string,
  verifyGitIdentity: VerifyGitIdentity,
): ManagerAdapter['inspectInstalled'] {
  const loader = join(root, '.pnp.cjs')
  if (!existsSync(loader)) return

  const helper = fileURLToPath(new URL('./yarn4-pnp.js', import.meta.url))
  return (project, dependency, locked, skill) => {
    let inspection: PnpInspection | null
    try {
      const result = execFileSync(
        process.execPath,
        [
          helper,
          loader,
          project.path,
          dependency.name,
          skill,
          locked.packageName ?? dependency.name,
          locked.version,
        ],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      )
      inspection = JSON.parse(result) as PnpInspection | null
    } catch (error) {
      throw new Error(
        `Could not inspect installed dependency ${dependency.name} in ${project.name} with Yarn Plug’n’Play. Reinstall dependencies from the lockfile.`,
        { cause: error },
      )
    }
    if (!inspection) return
    verifyGitIdentity(project, dependency, locked, inspection.locator)
    return inspection
  }
}

export function createYarn4Adapter(
  root: string,
  lock: unknown,
  manifest: Record<string, unknown>,
): ManagerAdapter {
  if (
    !isRecord(lock) ||
    !isRecord(lock.__metadata) ||
    typeof lock.__metadata.version !== 'number' ||
    !supportedVersions.includes(lock.__metadata.version)
  ) {
    throw new Error(
      'Unsupported Yarn lockfile format. Expected a Yarn 4 lockfile with metadata version 8, 9, or 10.',
    )
  }

  const descriptors = new Map<string, Record<string, unknown>>()
  const workspaces = new Map<string, Record<string, unknown>>()
  for (const [descriptions, entry] of Object.entries(lock)) {
    if (descriptions === '__metadata') continue
    if (!isRecord(entry) || typeof entry.resolution !== 'string')
      throw new Error('Invalid Yarn 4 lockfile entry')
    const locator = parseLocator(entry.resolution)
    if (locator?.reference.startsWith('workspace:')) {
      workspaces.set(locator.reference.slice('workspace:'.length), entry)
    }
    for (const descriptor of descriptions.split(/,\s+/)) {
      if (descriptors.has(descriptor)) throw new Error('Duplicate descriptor in Yarn lockfile')
      descriptors.set(descriptor, entry)
    }
  }

  const resolutions = Object.entries(
    isRecord(manifest.resolutions) ? manifest.resolutions : {},
  ).flatMap(([key, range]) => {
    const pattern = resolutionPattern.exec(key)?.groups
    return pattern && typeof range === 'string' ? [{ pattern, range: normalizeRange(range) }] : []
  })

  function lockedEntry(project: Project, dependency: DirectDependency) {
    const { name, specifier } = dependency
    const workspace = workspaces.get(project.relativePath)
    const locator =
      typeof workspace?.resolution === 'string' ? parseLocator(workspace.resolution) : undefined
    const request =
      isRecord(workspace?.dependencies) && Object.hasOwn(workspace.dependencies, name)
        ? workspace.dependencies[name]
        : undefined
    const missing = () =>
      new Error(
        `No matching locked version for ${name} in ${project.name}. Regenerate yarn.lock with yarn install.`,
      )
    if (
      typeof request !== 'string' ||
      !locator ||
      (typeof project.manifest.name === 'string' && locator.packageName !== project.name) ||
      (request !== specifier && request !== normalizeRange(specifier))
    )
      throw missing()

    // Yarn records overrides under the substituted descriptor while keeping
    // the original request in the workspace entry.
    const override = resolutions.find(
      ({ pattern }) =>
        pattern.name === name &&
        (!pattern.request || normalizeRange(pattern.request) === request) &&
        (!pattern.issuer ||
          (pattern.issuer === locator.packageName &&
            (!pattern.issuerReference ||
              normalizeRange(pattern.issuerReference) === locator.reference))),
    )
    const entry = descriptors.get(`${name}@${override?.range ?? request}`)
    if (!entry) throw missing()
    return entry
  }

  function verifyGitIdentity(
    project: Project,
    dependency: DirectDependency,
    locked: LockedDependency,
    installedLocator: unknown,
  ) {
    if (locked.git && installedLocator !== lockedEntry(project, dependency).resolution) {
      throw new Error(
        `Installed package for ${dependency.name} in ${project.name} does not match locked Git commit ${locked.git.commit}. Reinstall dependencies from the lockfile.`,
      )
    }
  }

  const statePath = join(root, 'node_modules/.yarn-state.yml')
  let installedLocators: Map<string, string> | undefined

  return {
    inspectInstalled: pnpInspector(root, verifyGitIdentity),
    resolve(project, dependency) {
      return resolvePackage(lockedEntry(project, dependency), project, dependency)
    },
    verifyInstalled(project, dependency, locked, installedPath) {
      if (!locked.git || !existsSync(statePath)) return
      if (!installedLocators) {
        const state: unknown = parse(readFileSync(statePath, 'utf8'))
        installedLocators = new Map()
        if (isRecord(state)) {
          for (const [locator, entry] of Object.entries(state)) {
            if (!isRecord(entry) || !Array.isArray(entry.locations)) continue
            for (const path of entry.locations) {
              if (typeof path === 'string') installedLocators.set(path, locator)
            }
          }
        }
      }
      const path = relative(root, installedPath).split(sep).join('/')
      verifyGitIdentity(project, dependency, locked, installedLocators.get(path))
    },
  }
}
