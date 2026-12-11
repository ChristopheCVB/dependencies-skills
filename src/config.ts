import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getSupportedAgents } from 'skills'
import { z } from 'zod'
import { gitRepository } from './sources/repository.js'

const invalidSource = 'Expected a Git URL or GitHub owner/repo'
const invalidAgent = 'Expected a supported Skills agent ID'

const mappingSchema = z.strictObject({
  dependency: z
    .string()
    .regex(/^(?:@[\w-][\w.-]*\/)?[\w][\w.-]*$/, 'Expected a direct dependency name'),
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,254}$/, 'Expected a valid skill name')
    .refine(
      name => !name.endsWith('.') && !/^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/.test(name),
      'Expected a skill name usable as a directory on all platforms',
    ),
  source: z
    .string(invalidSource)
    .transform((source, ctx) => {
      const repository = gitRepository(source)
      if (repository) return repository
      ctx.issues.push({ code: 'custom', input: source, message: invalidSource })
      return z.NEVER
    })
    .optional(),
  gitTag: z
    .string()
    .includes('{version}', 'gitTag must be a pattern containing {version}')
    .optional(),
})

const configSchema = z.strictObject({
  projects: z
    .array(
      z
        .string()
        .refine(project => project.trim().length > 0, 'Expected a nonblank project selector'),
    )
    .nonempty('Expected at least one project'),
  mappings: z
    .array(mappingSchema)
    .nonempty('Expected at least one skill mapping')
    .superRefine((mappings, ctx) => {
      const names = new Set<string>()
      for (const [index, { name }] of mappings.entries()) {
        if (names.has(name))
          ctx.addIssue({
            code: 'custom',
            path: [index, 'name'],
            message: `Duplicate skill mapping for ${name}`,
          })
        names.add(name)
      }
    }),
  agent: z
    .string(invalidAgent)
    .transform((id, ctx) => {
      const agent = getSupportedAgents().find(agent => agent.id === id)
      if (agent) return agent
      ctx.issues.push({ code: 'custom', input: id, message: invalidAgent })
      return z.NEVER
    })
    .prefault('universal'),
})

export type Mapping = z.output<typeof mappingSchema>
export type Config = z.output<typeof configSchema>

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
  const result = configSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
  if (!result.success)
    throw new Error(`Invalid skills config at ${path}\n${z.prettifyError(result.error)}`)
  return result.data
}

export function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0)
}

export function selectManager(root: string, manifest: Record<string, unknown>, override?: string) {
  function lockPath(manager: Manager) {
    return lockfiles[manager].map(file => join(root, file)).find(existsSync)
  }

  const declared = manifest.packageManager
  const requested =
    override ?? (typeof declared === 'string' ? declared.split('@', 1)[0] : declared)
  if (requested !== undefined) {
    if (typeof requested !== 'string' || !Object.hasOwn(lockfiles, requested)) {
      throw new Error(`Unsupported package manager: ${String(requested)}`)
    }
    const manager = requested as Manager
    const path = lockPath(manager)
    if (!path) throw new Error(`The ${manager} lockfile is unavailable in ${root}`)
    return { manager, path }
  }
  const candidates = (Object.keys(lockfiles) as Manager[]).flatMap(manager => {
    const path = lockPath(manager)
    return path ? [{ manager, path }] : []
  })
  if (!candidates.length) throw new Error(`No supported package manager lockfile in ${root}`)
  if (candidates.length > 1) {
    throw new Error(
      `Ambiguous package manager lockfiles (${candidates.map(({ manager }) => manager).join(', ')}). Use --package-manager.`,
    )
  }
  return candidates[0]
}
