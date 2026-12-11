import { join, posix } from 'node:path'
import { globSync } from 'tinyglobby'
import { isRecord, readJsonObject, stringArray } from './config.js'
import type { LockedGit } from './sources/git.js'

export interface Project {
  name: string
  path: string
  relativePath: string
  manifest: Record<string, unknown>
}

const groups = ['optionalDependencies', 'dependencies', 'devDependencies'] as const
export const exactPackageVersion = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i

export interface DirectDependency {
  name: string
  specifier: string
  group: (typeof groups)[number]
}

export interface LockedDependency {
  version: string
  packageName?: string
  git?: LockedGit
}

export interface InstalledPackage {
  manifest: Record<string, unknown>
  bundledSkill?: string
}

export interface ManagerAdapter {
  workspacePatterns?: string[]
  resolve(
    project: Project,
    dependency: DirectDependency,
  ): LockedDependency | Promise<LockedDependency>
  inspectInstalled?(
    project: Project,
    dependency: DirectDependency,
    locked: LockedDependency,
    skill: string,
  ): InstalledPackage | undefined
  locateInstalled?(project: Project, dependency: DirectDependency): string | undefined
  verifyInstalled?(
    project: Project,
    dependency: DirectDependency,
    locked: LockedDependency,
    installedPath: string,
  ): void
}

export function dependencyDeclaration(
  project: Project,
  name: string,
): DirectDependency | undefined {
  for (const group of groups) {
    const dependencies = project.manifest[group]
    if (!isRecord(dependencies) || !Object.hasOwn(dependencies, name)) continue
    const specifier = dependencies[name]
    if (typeof specifier !== 'string' || !specifier.trim()) {
      throw new Error(`${project.name} has an invalid ${group} declaration for ${name}`)
    }
    return { name, specifier, group }
  }
}

function workspacePatterns(manifest: Record<string, unknown>): string[] {
  if (manifest.workspaces === undefined) return []
  const patterns = isRecord(manifest.workspaces)
    ? manifest.workspaces.packages
    : manifest.workspaces
  if (!stringArray(patterns)) throw new Error('Expected an array of workspace paths')
  return patterns
}

export function selectProjects(
  root: string,
  manifest: Record<string, unknown>,
  selectors: string[],
  patterns = workspacePatterns(manifest),
): Project[] {
  const workspaceFiles = globSync(
    patterns.map(pattern => `${pattern.replace(/\/+$/, '')}/package.json`),
    {
      cwd: root,
      ignore: ['**/node_modules/**', '**/.git/**'],
      followSymbolicLinks: false,
    },
  )
  const paths = new Set([
    '.',
    ...workspaceFiles.map(file => posix.dirname(file.replaceAll('\\', '/'))),
  ])
  const projects = [...paths].map(relativePath => {
    const path = join(root, relativePath)
    const projectManifest =
      relativePath === '.' ? manifest : readJsonObject(join(path, 'package.json'))
    const name = typeof projectManifest.name === 'string' ? projectManifest.name : relativePath
    return { name, path, relativePath, manifest: projectManifest }
  })

  const selected = new Set<Project>()
  for (const selector of selectors) {
    const normalized = selector.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
    const matches =
      selector === '.' || selector === './'
        ? [projects[0]]
        : projects.filter(
            ({ name, relativePath }) => name === selector || relativePath === normalized,
          )
    if (!matches.length) throw new Error(`No project matches selector "${selector}"`)
    if (matches.length > 1) throw new Error(`Ambiguous project selector "${selector}"`)
    selected.add(matches[0])
  }
  return [...selected]
}
