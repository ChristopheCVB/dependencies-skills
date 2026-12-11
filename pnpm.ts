import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'
import { isRecord, readJsonObject, stringArray } from './config.js'
import type { ManagerAdapter } from './project.js'

const registryAlias = /^npm:((?:@[\w.-]+\/)?[\w][\w.-]*)@/
const registryResolution = /^(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?)(?:\(.*\))?$/i

export function createPnpmAdapter(root: string, lockPath: string): ManagerAdapter {
  const documents = parseAllDocuments(readFileSync(lockPath, 'utf8'))
  const lock = documents.map((document) => {
    if (document.errors.length) throw new Error(`Invalid pnpm lockfile: ${document.errors[0].message}`)
    return document.toJS() as unknown
  }).findLast((value) => isRecord(value) && Object.hasOwn(value, 'importers'))
  if (!isRecord(lock) || (lock.lockfileVersion !== '9.0' && lock.lockfileVersion !== 9) || !isRecord(lock.importers)) {
    throw new Error('Unsupported pnpm lockfile format. Expected lockfileVersion 9.0 with project importers.')
  }
  const { importers, overrides, packages } = lock

  const workspacePath = join(root, 'pnpm-workspace.yaml')
  const workspace: unknown = existsSync(workspacePath) ? parse(readFileSync(workspacePath, 'utf8')) : undefined
  if (isRecord(workspace) && workspace.packages !== undefined && !stringArray(workspace.packages)) {
    throw new Error('Expected a packages array in pnpm-workspace.yaml')
  }
  const workspacePatterns = isRecord(workspace) && stringArray(workspace.packages) ? workspace.packages :
    existsSync(workspacePath) ? ['**'] : []
  const settings = readJsonObject(join(root, 'package.json')).pnpm
  const declaredOverrides = isRecord(workspace) && isRecord(workspace.overrides) ? workspace.overrides :
    isRecord(settings) && isRecord(settings.overrides) ? settings.overrides : {}

  return {
    workspacePatterns,
    resolve(project, dependency) {
      const { name, group, specifier } = dependency
      const importer = importers[project.relativePath]
      const dependencies = isRecord(importer) ? importer[group] : undefined
      const entry = isRecord(dependencies) && Object.hasOwn(dependencies, name) ? dependencies[name] : undefined
      const override = Object.hasOwn(declaredOverrides, name) ? declaredOverrides[name] : undefined
      const request = typeof override === 'string' && isRecord(overrides) && overrides[name] === override ?
        override : specifier
      if (!isRecord(entry) || typeof entry.version !== 'string' || entry.specifier !== request) {
        throw new Error(`No matching locked version for ${name} in ${project.name}. Regenerate the pnpm lockfile with pnpm install.`)
      }
      const [, alias] = registryAlias.exec(request) ?? []
      const packageName = alias ?? name
      const aliasPrefix = `${packageName}@`
      const reference = alias && entry.version.startsWith(aliasPrefix) ? entry.version.slice(aliasPrefix.length) : entry.version
      const [, version] = registryResolution.exec(reference) ?? []
      const pkg = isRecord(packages) && version ? packages[`${packageName}@${version}`] : undefined
      if (!version || !isRecord(pkg) || !isRecord(pkg.resolution) ||
          Object.hasOwn(pkg.resolution, 'directory') || Object.hasOwn(pkg.resolution, 'repo') ||
          Object.hasOwn(pkg.resolution, 'type')) {
        throw new Error(`${name} in ${project.name} has an unsupported pnpm resolution: ${entry.version}`)
      }
      return { version, packageName }
    },
  }
}
