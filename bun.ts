import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser'
import { isRecord } from './config.js'
import { locateNodeModule } from './installed.js'
import type { DirectDependency, ManagerAdapter, Project } from './project.js'

const registryResolution = /^((?:@[^/@\s]+\/)?[^/@\s]+)@(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?)$/i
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
  const missing = () => new Error(`No matching locked version for ${name} in ${project.name}. Regenerate bun.lock with bun install.`)
  if (!isRecord(declarations) || !Object.hasOwn(declarations, name) || declarations[name] !== specifier ||
      (Array.isArray(unresolved) && unresolved.includes(name))) throw missing()

  let key = name
  if (!root) {
    if (!isRecord(workspace) || workspace.name !== project.name) throw missing()
    const member = packages[project.name]
    // A registry package can occupy the workspace's name in the root node_modules.
    const linked = Array.isArray(member) && member[0] === `${project.name}@workspace:${project.relativePath}`
    const nested = `${linked ? '' : './'}${project.name}/${name}`
    if (Object.hasOwn(packages, nested)) key = nested
  }

  if (!Object.hasOwn(packages, key)) throw missing()
  return { row: packages[key], nested: key !== name }
}

export function createBunAdapter(lockPath: string): ManagerAdapter {
  if (basename(lockPath) === 'bun.lockb') {
    throw new Error('Unsupported Bun lockfile format: bun.lockb. Run bun install --save-text-lockfile --frozen-lockfile --lockfile-only to migrate to bun.lock.')
  }
  const errors: ParseError[] = []
  const lock: unknown = parse(readFileSync(lockPath, 'utf8'), errors, { allowTrailingComma: true })
  if (errors.length) {
    const { error, offset } = errors[0]
    throw new Error(`Invalid bun.lock: ${printParseErrorCode(error)} at offset ${offset}`)
  }
  if (!isRecord(lock) || typeof lock.lockfileVersion !== 'number' || !supportedVersions.includes(lock.lockfileVersion) ||
      !isRecord(lock.workspaces) || !isRecord(lock.packages)) {
    throw new Error('Unsupported Bun lockfile format. Expected bun.lock version 0, 1, 2, or 3 with workspace and package tables.')
  }
  const { workspaces, packages } = lock

  return {
    resolve(project, dependency) {
      const { row } = selectBunPackage(workspaces, packages, project, dependency)
      if (!Array.isArray(row) || typeof row[0] !== 'string') {
        throw new Error(`Invalid Bun package entry for ${dependency.name} in ${project.name}`)
      }
      const [, packageName, version] = registryResolution.exec(row[0]) ?? []
      if (!version) throw new Error(`${dependency.name} in ${project.name} has an unsupported Bun resolution: ${row[0]}`)
      if (typeof row[1] !== 'string' || !isRecord(row[2]) || typeof row[3] !== 'string') {
        throw new Error(`Invalid Bun registry entry for ${dependency.name} in ${project.name}`)
      }
      return { version, packageName }
    },
    locateInstalled(project, dependency) {
      const { nested } = selectBunPackage(workspaces, packages, project, dependency)
      if (!nested) return locateNodeModule(project.path, dependency.name)

      const path = join(project.path, 'node_modules', dependency.name)
      if (existsSync(join(path, 'package.json'))) return path
    },
  }
}
