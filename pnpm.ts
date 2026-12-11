import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'
import { isRecord, stringArray } from './config.js'
import type { ManagerAdapter } from './project.js'

const registryResolution = /^(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?)(?:\(.*\))?$/i

export function createPnpmAdapter(root: string, lockPath: string): ManagerAdapter {
  const documents = parseAllDocuments(readFileSync(lockPath, 'utf8'))
  const lock = documents.map((document) => {
    if (document.errors.length) throw new Error(`Invalid pnpm lockfile: ${document.errors[0].message}`)
    return document.toJS() as unknown
  }).find((value) => isRecord(value) && Object.hasOwn(value, 'importers'))
  if (!isRecord(lock) || String(lock.lockfileVersion) !== '9.0' || !isRecord(lock.importers)) {
    throw new Error('Unsupported pnpm lockfile format. Expected lockfileVersion 9.0 with project importers.')
  }
  const { importers, packages } = lock

  const workspacePath = join(root, 'pnpm-workspace.yaml')
  const workspace: unknown = existsSync(workspacePath) ? parse(readFileSync(workspacePath, 'utf8')) : undefined
  if (isRecord(workspace) && workspace.packages !== undefined && !stringArray(workspace.packages)) {
    throw new Error('Expected a packages array in pnpm-workspace.yaml')
  }
  const workspacePatterns = isRecord(workspace) && stringArray(workspace.packages) ? workspace.packages :
    existsSync(workspacePath) ? ['**'] : []

  return {
    workspacePatterns,
    resolve(project, dependency) {
      const { name, group, specifier } = dependency
      const importer = importers[project.relativePath]
      const dependencies = isRecord(importer) ? importer[group] : undefined
      const entry = isRecord(dependencies) && Object.hasOwn(dependencies, name) ? dependencies[name] : undefined
      if (!isRecord(entry) || typeof entry.version !== 'string' || entry.specifier !== specifier) {
        throw new Error(`No matching locked version for ${name} in ${project.name}. Regenerate the pnpm lockfile with pnpm install.`)
      }
      const [, version] = registryResolution.exec(entry.version) ?? []
      const pkg = isRecord(packages) && version ? packages[`${name}@${version}`] : undefined
      if (!version || !isRecord(pkg) || !isRecord(pkg.resolution) ||
          Object.hasOwn(pkg.resolution, 'directory') || Object.hasOwn(pkg.resolution, 'repo') ||
          Object.hasOwn(pkg.resolution, 'type')) {
        throw new Error(`${name} in ${project.name} has an unsupported pnpm resolution: ${entry.version}`)
      }
      return { version }
    },
  }
}
