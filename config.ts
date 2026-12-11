import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getSupportedAgents, type AgentInfo } from 'skills'
import { gitRepository, type GitRepository } from './repository.js'

export interface Mapping {
  dependency: string
  name: string
  source?: GitRepository
  gitTag?: string
}

export interface Config {
  projects: string[]
  mappings: Mapping[]
  agent: AgentInfo
}

const lockfiles = {
  pnpm: ['pnpm-lock.yaml'],
  npm: ['npm-shrinkwrap.json', 'package-lock.json'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
}

export type Manager = keyof typeof lockfiles

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function readJsonObject(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(value)) throw new Error(`Expected a JSON object in ${path}`)
  return value
}

export function readConfig(path: string): Config {
  if (!existsSync(path)) throw new Error(`Skills config is unavailable at ${path}`)
  const config = readJsonObject(path)
  if (!Array.isArray(config.projects) || !config.projects.length ||
      !config.projects.every((project) => typeof project === 'string' && project.trim()) ||
      !Array.isArray(config.mappings) || !config.mappings.length) {
    throw new Error('Expected nonempty projects and mappings arrays in the skills config')
  }
  const agentId = config.agent === undefined ? 'universal' : config.agent
  const agent = getSupportedAgents().find(({ id }) => id === agentId)
  if (!agent) throw new Error('Expected a supported Skills agent ID in the agent field')

  const names = new Set<string>()
  const mappings = config.mappings.map((mapping: unknown) => {
    if (!isRecord(mapping)) throw new Error('Expected a skill mapping object')
    const { dependency, name, source, gitTag } = mapping
    if (typeof dependency !== 'string' || !/^(?:@[\w-][\w.-]*\/)?[\w][\w.-]*$/.test(dependency) ||
        typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,254}$/.test(name) ||
        name.endsWith('.') || /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/.test(name)) {
      throw new Error('Each skill mapping requires a direct dependency and a valid skill name')
    }
    const repository = typeof source === 'string' ? gitRepository(source) : undefined
    if (source !== undefined && !repository) throw new Error(`${name}: expected a Git URL or GitHub owner/repo in source`)
    if (gitTag !== undefined && (typeof gitTag !== 'string' || !gitTag.includes('{version}'))) {
      throw new Error(`${name}: gitTag must be a pattern containing {version}`)
    }
    if (names.has(name)) throw new Error(`Duplicate skill mapping for ${name}`)
    names.add(name)
    return { dependency, name, source: repository, gitTag }
  })
  return { projects: config.projects, mappings, agent }
}

export function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0)
}

export function selectManager(root: string, manifest: Record<string, unknown>, override?: string) {
  function lockPath(manager: Manager) {
    return lockfiles[manager].map((file) => join(root, file)).find(existsSync)
  }

  const declared = manifest.packageManager
  const requested = override ?? (typeof declared === 'string' ? declared.split('@', 1)[0] : declared)
  if (requested !== undefined) {
    if (typeof requested !== 'string' || !Object.hasOwn(lockfiles, requested)) {
      throw new Error(`Unsupported package manager: ${String(requested)}`)
    }
    const manager = requested as Manager
    const path = lockPath(manager)
    if (!path) throw new Error(`The ${manager} lockfile is unavailable in ${root}`)
    return { manager, path }
  }
  const candidates = (Object.keys(lockfiles) as Manager[]).flatMap((manager) => {
    const path = lockPath(manager)
    return path ? [{ manager, path }] : []
  })
  if (!candidates.length) throw new Error(`No supported package manager lockfile in ${root}`)
  if (candidates.length > 1) {
    throw new Error(`Ambiguous package manager lockfiles (${candidates.map(({ manager }) => manager).join(', ')}). Use --package-manager.`)
  }
  return candidates[0]
}
