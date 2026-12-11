import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser'
import { readBunGitHubArchive } from './bun-archive.js'
import { isRecord } from '../config.js'
import { lockedGit, readLockedGitManifest, type LockedGit } from '../sources/git.js'
import { locateNodeModule } from '../installed.js'
import type { DirectDependency, ManagerAdapter, Project } from '../project.js'
import { fullCommit, gitRepository } from '../sources/repository.js'

const registryResolution =
  /^((?:@[^/@\s]+\/)?[^/@\s]+)@(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?)$/i
const gitResolution = /^((?:@[^/@\s]+\/)?[^/@\s]+)@((?:git\+|github:)[^#]+)#([a-f0-9]+)$/i
const supportedVersions = [0, 1, 2, 3]

function selectBunPackage(
  workspaces: Record<string, unknown>,
  packages: Record<string, unknown>,
  project: Project,
  dependency: DirectDependency,
) {
  const { name, group, specifier } = dependency
  const root = project.relativePath === '.'
  const workspace = workspaces[root ? '' : project.relativePath]
  const declarations = isRecord(workspace) ? workspace[group] : undefined
  const unresolved = isRecord(workspace) ? workspace.unresolved : undefined
  const missing = () =>
    new Error(
      `No matching locked version for ${name} in ${project.name}. Regenerate bun.lock with bun install.`,
    )
  if (
    !isRecord(declarations) ||
    !Object.hasOwn(declarations, name) ||
    declarations[name] !== specifier ||
    (Array.isArray(unresolved) && unresolved.includes(name))
  )
    throw missing()

  let key = name
  if (!root) {
    if (!isRecord(workspace) || workspace.name !== project.name) throw missing()
    const member = packages[project.name]
    // A registry package can occupy the workspace's name in the root node_modules.
    const linked =
      Array.isArray(member) && member[0] === `${project.name}@workspace:${project.relativePath}`
    const nested = `${linked ? '' : './'}${project.name}/${name}`
    if (Object.hasOwn(packages, nested)) key = nested
  }

  if (!Object.hasOwn(packages, key)) throw missing()
  return { row: packages[key], nested: key !== name }
}

function mayOverrideDependency(overrides: unknown, project: Project, dependency: DirectDependency) {
  if (overrides === undefined) return false
  if (!isRecord(overrides)) return true

  return Object.entries(overrides).some(([selector, rule]) => {
    // Ranged target rules select registry or catalog declarations. Git can
    // still be overridden by name, including under a selected workspace.
    if (selector === dependency.name && (!isRecord(rule) || Object.hasOwn(rule, '.'))) return true
    return (
      (selector === project.name || selector.startsWith(`${project.name}@`)) &&
      isRecord(rule) &&
      Object.hasOwn(rule, dependency.name)
    )
  })
}

function fullDeclaration(specifier: string) {
  const separator = specifier.indexOf('#')
  if (separator !== -1)
    return lockedGit(specifier.slice(0, separator), specifier.slice(separator + 1))
}

export function createBunAdapter(lockPath: string): ManagerAdapter {
  if (basename(lockPath) === 'bun.lockb') {
    throw new Error(
      'Unsupported Bun lockfile format: bun.lockb. Run bun install --save-text-lockfile --frozen-lockfile --lockfile-only to migrate to bun.lock.',
    )
  }
  const errors: ParseError[] = []
  const lock: unknown = parse(readFileSync(lockPath, 'utf8'), errors, { allowTrailingComma: true })
  if (errors.length) {
    const { error, offset } = errors[0]
    throw new Error(`Invalid bun.lock: ${printParseErrorCode(error)} at offset ${offset}`)
  }
  if (
    !isRecord(lock) ||
    typeof lock.lockfileVersion !== 'number' ||
    !supportedVersions.includes(lock.lockfileVersion) ||
    !isRecord(lock.workspaces) ||
    !isRecord(lock.packages)
  ) {
    throw new Error(
      'Unsupported Bun lockfile format. Expected bun.lock version 0, 1, 2, or 3 with workspace and package tables.',
    )
  }
  const { workspaces, packages, overrides } = lock
  const archives = new Map<string, Awaited<ReturnType<typeof readBunGitHubArchive>>>()
  const gitManifests = new Map<string, ReturnType<typeof readLockedGitManifest>>()

  function gitManifest(git: LockedGit) {
    const key = `${git.repository.locator}#${git.commit}`
    const manifest = gitManifests.get(key) ?? readLockedGitManifest(git)
    gitManifests.set(key, manifest)
    return manifest
  }

  async function resolveGit(
    row: unknown[],
    packageName: string,
    locator: string,
    ref: string,
    project: Project,
    dependency: DirectDependency,
  ) {
    const [, metadata, marker, integrity] = row
    const context = `${dependency.name} in ${project.name}`
    const guidance = 'Supply a full Git commit pin or regenerate bun.lock with bun install.'
    const unverifiable = () =>
      new Error(`Unverifiable Bun Git resolution for ${context}. ${guidance}`)
    if (
      !isRecord(metadata) ||
      typeof marker !== 'string' ||
      (integrity !== undefined && typeof integrity !== 'string')
    ) {
      throw unverifiable()
    }

    let evidence
    if (locator.startsWith('git+')) {
      const git = lockedGit(locator, ref)
      if (!git || marker !== git.commit) throw unverifiable()
      evidence = { ...gitManifest(git), git }
    } else {
      const repository = gitRepository(locator)
      const markerRef = /^[\w.-]+-([a-f0-9]{7,40})$/i.exec(marker)?.[1]?.toLowerCase()
      if (
        !repository?.github ||
        !markerRef ||
        ref.length < 7 ||
        ref.length > 40 ||
        (!markerRef.startsWith(ref) && !ref.startsWith(markerRef))
      )
        throw unverifiable()

      const declared = mayOverrideDependency(overrides, project, dependency)
        ? undefined
        : fullDeclaration(dependency.specifier)
      if (
        declared &&
        (declared.repository.identity !== repository.identity || !declared.commit.startsWith(ref))
      ) {
        throw unverifiable()
      }

      const lockedRef = declared?.commit ?? ref
      if (integrity) {
        const key = `${repository.identity}#${lockedRef}:${marker}:${integrity}`
        const archive =
          archives.get(key) ??
          (await readBunGitHubArchive(repository, lockedRef, marker, integrity))
        archives.set(key, archive)
        evidence = { ...archive, git: { commit: archive.commit, repository } }
      } else {
        if (!fullCommit.test(lockedRef)) throw unverifiable()
        const git = { commit: lockedRef, repository: declared?.repository ?? repository }
        evidence = { ...gitManifest(git), git }
      }
      if (!evidence.git.commit.startsWith(markerRef)) throw unverifiable()
    }

    if (evidence.packageName !== packageName) {
      throw new Error(
        `Git commit ${evidence.git.commit} identifies ${evidence.packageName}, expected ${packageName}. Regenerate bun.lock.`,
      )
    }
    const { git, version } = evidence
    return { git, version, packageName }
  }

  return {
    resolve(project, dependency) {
      const { row } = selectBunPackage(workspaces, packages, project, dependency)
      if (!Array.isArray(row) || typeof row[0] !== 'string') {
        throw new Error(`Invalid Bun package entry for ${dependency.name} in ${project.name}`)
      }
      const gitMatch = gitResolution.exec(row[0])
      if (gitMatch) {
        const [, packageName, locator, ref] = gitMatch
        return resolveGit(row, packageName, locator, ref.toLowerCase(), project, dependency)
      }

      const [, packageName, version] = registryResolution.exec(row[0]) ?? []
      if (!version)
        throw new Error(
          `${dependency.name} in ${project.name} has an unsupported Bun resolution: ${row[0]}`,
        )
      if (typeof row[1] !== 'string' || !isRecord(row[2]) || typeof row[3] !== 'string') {
        throw new Error(`Invalid Bun registry entry for ${dependency.name} in ${project.name}`)
      }
      return { version, packageName }
    },
    verifyInstalled(project, dependency, locked, installedPath) {
      if (!locked.git) return
      const { row } = selectBunPackage(workspaces, packages, project, dependency)
      const markerPath = join(installedPath, '.bun-tag')
      if (
        !Array.isArray(row) ||
        !existsSync(markerPath) ||
        readFileSync(markerPath, 'utf8') !== row[2]
      ) {
        throw new Error(
          `Installed package for ${dependency.name} in ${project.name} does not match locked Git commit ${locked.git.commit}. Reinstall dependencies from the lockfile.`,
        )
      }
    },
    locateInstalled(project, dependency) {
      const { nested } = selectBunPackage(workspaces, packages, project, dependency)
      if (!nested) return locateNodeModule(project.path, dependency.name)

      const path = join(project.path, 'node_modules', dependency.name)
      if (existsSync(join(path, 'package.json'))) return path
    },
  }
}
