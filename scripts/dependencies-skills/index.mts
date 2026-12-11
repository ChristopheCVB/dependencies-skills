import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineCommand, runMain } from 'citty'
import { createConsola } from 'consola'
import { getSupportedAgents, type AgentInfo } from 'skills'

interface Mapping {
  dependency: string
  name: string
  source: string
  gitTag?: string
}
interface Config {
  projects: string[]
  mappings: Mapping[]
  agent: AgentInfo
}
interface TagCandidate {
  name: string
  commit?: string
}
type SkillPair = Mapping & { tags: TagCandidate[] }
type ResolvedSkill = SkillPair & { tag: string; commit: string }
interface SkillLock {
  skills?: Record<string, { source: string; ref?: string; commit?: string; computedHash?: string }>
}
interface InstalledSkill {
  name: string
  status: string
}
interface DependencyVersion {
  version: string
  resolved?: string
}
type DependencyVersions = Record<string, DependencyVersion>
interface WorkspacePackage {
  name: string
  path: string
  dependencies?: DependencyVersions
  devDependencies?: DependencyVersions
  optionalDependencies?: DependencyVersions
}

const logger = createConsola().withTag('dependencies-skills')
const root = process.cwd()
const lockfile = 'skills-lock.json'
const skillsDirectory = '.agents/skills'
const skillsCli = fileURLToPath(import.meta.resolve('skills/bin/cli.mjs'))
const fullCommit = /^[a-f0-9]{40}$/
const packageVersion = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readConfig(path: string): Config {
  const config: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(config) ||
      !Array.isArray(config.projects) || !config.projects.length ||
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
    if (typeof dependency !== 'string' || !/^(?:@[\w.-]+\/)?[\w][\w.-]*$/.test(dependency) ||
        typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(name) ||
        typeof source !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(source)) {
      throw new Error('Each skill mapping requires a pnpm dependency, a skill name, and a GitHub owner/repo')
    }
    if (gitTag !== undefined && (typeof gitTag !== 'string' || !gitTag.includes('{version}'))) {
      throw new Error(`${name}: gitTag must be a pattern containing {version}`)
    }
    if (names.has(name)) throw new Error(`Duplicate skill mapping for ${name}`)
    names.add(name)
    return { dependency, name, source, gitTag }
  })
  return { projects: config.projects, mappings, agent }
}

function readProjects(config: Config) {
  const dependencies = [...new Set(config.mappings.map(({ dependency }) => dependency))]
  const projects = new Map<string, WorkspacePackage>()
  for (const selector of config.projects) {
    const selected: WorkspacePackage[] = JSON.parse(execFileSync('pnpm', [
      '--filter', selector, '--fail-if-no-match', 'list', ...dependencies,
      '--depth', '0', '--json', '--lockfile-only',
    ], { cwd: root, encoding: 'utf8' }))
    for (const project of selected) projects.set(project.path, project)
  }
  return [...projects.values()]
}

function dependencyGitTag(project: WorkspacePackage, mapping: Mapping, resolved = ''): TagCandidate | undefined {
  const codeload = /^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/([a-f0-9]{40})$/
  const gitUrl = /^(?:(?:git\+)?(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)|github:|git@github\.com:)?([^/#]+\/[^/#]+?)(?:\.git)?#(.+)$/
  const [, repository, commit] = codeload.exec(resolved) ?? gitUrl.exec(resolved) ?? []
  if (repository?.toLowerCase() !== mapping.source.toLowerCase() || !fullCommit.test(commit ?? '')) return

  const manifest = JSON.parse(readFileSync(join(project.path, 'package.json'), 'utf8'))
  const specifier: unknown = manifest.optionalDependencies?.[mapping.dependency] ??
    manifest.dependencies?.[mapping.dependency] ?? manifest.devDependencies?.[mapping.dependency]
  if (typeof specifier !== 'string') return

  const [, declaredRepository, ref] = gitUrl.exec(specifier) ?? []
  if (declaredRepository?.toLowerCase() !== repository.toLowerCase() || !ref) return
  const tag = ref.replace(/^refs\/tags\//, '')
  if (tag.startsWith('refs/') || fullCommit.test(tag) || !isGitTag(tag)) return

  return { name: tag, commit }
}

function isGitTag(tag: string) {
  return /^[\w./@+-]+$/.test(tag) &&
    spawnSync('git', ['check-ref-format', `refs/tags/${tag}`], { stdio: 'ignore' }).status === 0
}

function findPackagedSkills(projectPath: string, dependency: string, version: string): string[] {
  for (let directory = projectPath; ; directory = dirname(directory)) {
    const packagePath = join(directory, 'node_modules', dependency)
    const manifestPath = join(packagePath, 'package.json')
    if (existsSync(manifestPath)) {
      const manifest: { version?: string } = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.version !== version) return []

      // These are the package locations scanned by the Skills CLI's sync command.
      return globSync(['SKILL.md', 'skills/*/SKILL.md', 'dist/skills/*/SKILL.md'], {
        cwd: packagePath,
        followSymlinks: true,
      }).filter((path) => statSync(join(packagePath, path), { throwIfNoEntry: false })?.isFile()).sort()
    }
    if (directory === dirname(directory)) return []
  }
}

function resolvePairs(config: Config): SkillPair[] {
  const projects = readProjects(config)
  return config.mappings.map((mapping) => {
    const { dependency, gitTag } = mapping
    const matches = projects.flatMap((project) => {
      const entry = project.optionalDependencies?.[dependency] ??
        project.dependencies?.[dependency] ?? project.devDependencies?.[dependency]
      return entry ? [{ project, entry }] : []
    })
    const version = matches[0]?.entry.version
    if (!version) throw new Error(`No locked version for ${dependency} in the selected projects`)
    if (matches.some(({ entry }) => entry.version !== version)) {
      const versions = matches.map(({ project, entry }) => `${project.name} at ${entry.version}`)
      throw new Error(`Conflicting versions of ${dependency}: ${versions.join(', ')}`)
    }
    if (!packageVersion.test(version)) throw new Error(`${dependency} has an unsupported package version: ${version}`)
    for (const { project } of matches) {
      const packaged = findPackagedSkills(project.path, dependency, version)
      if (packaged.length) {
        throw new Error(
          `${dependency}@${version} in ${project.name} ships skill files (${packaged.join(', ')}). ` +
          `Review the ${mapping.name} mapping before syncing it from Git.`,
        )
      }
    }
    if (gitTag !== undefined) {
      const name = gitTag.replaceAll('{version}', version)
      if (!isGitTag(name)) throw new Error(`Invalid Git tag for ${dependency}: ${name}`)
      return { ...mapping, tags: [{ name }] }
    }

    const gitTags = matches.flatMap(({ project, entry }) => dependencyGitTag(project, mapping, entry.resolved) ?? [])
    return { ...mapping, tags: [...gitTags, { name: `v${version}` }, { name: version }] }
  })
}

function resolveUpstream(pair: SkillPair): ResolvedSkill {
  const refs = [...new Set(pair.tags.map(({ name }) => `refs/tags/${name}`))]
  const output = execFileSync('git', [
    'ls-remote', '--tags', `https://github.com/${pair.source}.git`,
    ...refs.flatMap((ref) => [ref, `${ref}^{}`]),
  ], { cwd: root, encoding: 'utf8' })
  const commits = new Map(output.trim().split('\n').map((line) => {
    const [commit, ref] = line.split('\t')
    return [ref, commit]
  }))

  for (const { name, commit: lockedCommit } of pair.tags) {
    const ref = `refs/tags/${name}`
    const commit = commits.get(`${ref}^{}`) ?? commits.get(ref)
    if (commit && (!lockedCommit || commit === lockedCommit)) return { ...pair, tag: name, commit }
  }
  throw new Error(`No matching Git tag for ${pair.name} in ${pair.source} (tried ${[...new Set(pair.tags.map(({ name }) => name))].join(', ')})`)
}

function runSkills(args: string[], cwd = root) {
  return execFileSync(process.execPath, [skillsCli, ...args, '--no-config'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, DO_NOT_TRACK: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

function findDrift(pairs: SkillPair[], cwd: string, lock: SkillLock) {
  const installed: InstalledSkill[] = JSON.parse(runSkills(['list', '--json'], cwd))
  return pairs.filter(({ name, source, tags }) => {
    const entry = lock.skills?.[name]
    return entry?.source !== source ||
      !tags.some(({ name: tag, commit }) => entry.ref === tag && (!commit || entry.commit === commit)) ||
      !fullCommit.test(entry.commit ?? '') ||
      !/^[a-f0-9]{64}$/.test(entry.computedHash ?? '') ||
      !installed.some((skill) => skill.name === name && skill.status === 'tracked')
  })
}

function readLock() {
  return existsSync(join(root, lockfile)) ? readFileSync(join(root, lockfile), 'utf8') : undefined
}

function sync(pairs: ResolvedSkill[], originalLock: string | undefined, agent: AgentInfo) {
  // Stage all downloads before replacing any installed skill or the shared lockfile.
  const staging = mkdtempSync(join(root, '.skills-sync-'))
  const replaced: { target: string; backup: string; hadSkill: boolean }[] = []
  let canCleanStaging = true
  try {
    if (originalLock !== undefined) writeFileSync(join(staging, lockfile), originalLock)
    const stagedSkills = join(staging, skillsDirectory)
    const agentSkills = join(staging, agent.projectSkillsDir)
    if (agentSkills !== stagedSkills) mkdirSync(stagedSkills, { recursive: true })
    for (const { name, source, tag, commit } of pairs) {
      logger.info(`Installing ${name} from ${source} at ${tag} for ${agent.id}`)
      runSkills(['add', `${source}@${commit}`, '--skill', name, '--agent', agent.id, '--yes', '--quiet'], staging)
      if (agentSkills !== stagedSkills) renameSync(join(agentSkills, name), join(stagedSkills, name))
    }

    const stagedLock: SkillLock = JSON.parse(readFileSync(join(staging, lockfile), 'utf8'))
    // Install the resolved commit so namespaced tags can't be parsed as skill selectors.
    for (const { name, tag, commit } of pairs) {
      const entry = stagedLock.skills?.[name]
      if (entry?.commit !== commit || entry.ref !== commit) throw new Error(`Could not install ${name} at ${tag}`)
      entry.ref = tag
    }
    const drift = findDrift(pairs.map((pair) => ({
      ...pair,
      tags: [{ name: pair.tag, commit: pair.commit }],
    })), staging, stagedLock)
    if (drift.length) {
      throw new Error(`Could not install ${drift.map(({ name, tags }) => `${name} at ${tags[0].name}`).join(', ')}`)
    }
    if (readLock() !== originalLock) {
      throw new Error('skills-lock.json changed during sync. Rerun sync with the same config.')
    }

    writeFileSync(join(staging, lockfile), `${JSON.stringify(stagedLock, null, 2)}\n`)
    mkdirSync(join(staging, 'backups'))
    mkdirSync(join(root, skillsDirectory), { recursive: true })
    for (const { name } of pairs) {
      const target = join(root, skillsDirectory, name)
      const backup = join(staging, 'backups', name)
      const hadSkill = lstatSync(target, { throwIfNoEntry: false }) !== undefined
      if (hadSkill) renameSync(target, backup)
      replaced.push({ target, backup, hadSkill })
      renameSync(join(stagedSkills, name), target)
    }
    renameSync(join(staging, lockfile), join(root, lockfile))
  } catch (error) {
    try {
      for (const { target, backup, hadSkill } of replaced.reverse()) {
        rmSync(target, { recursive: true, force: true })
        if (hadSkill) renameSync(backup, target)
      }
    } catch (rollbackError) {
      canCleanStaging = false
      logger.error(rollbackError)
      throw new AggregateError(
        [error, rollbackError],
        `Could not restore the skill files. Backups are in ${staging}`,
        { cause: rollbackError },
      )
    }
    throw error
  } finally {
    if (canCleanStaging) rmSync(staging, { recursive: true, force: true })
  }
}

function run(mode: 'check' | 'sync', path: string) {
  if (!existsSync(join(root, 'pnpm-lock.yaml'))) throw new Error('Run from the pnpm workspace root')
  logger.start(mode === 'check' ? `Checking skills using ${path}` : `Syncing skills using ${path}`)
  const config = readConfig(path)
  const pairs = resolvePairs(config)
  logger.info(`Comparing ${pairs.length} mapped skills with the pnpm lockfile`)
  const originalLock = readLock()
  const drift = findDrift(pairs, root, JSON.parse(originalLock ?? '{}'))

  if (drift.length && mode === 'check') {
    for (const { dependency, name, source, tags } of drift) {
      logger.warn(`${name} for ${dependency} is out of sync with ${source} (${tags.map(({ name }) => name).join(', ')})`)
    }
    throw new Error('Run sync with the same config and commit the skill files and skills-lock.json.')
  }
  if (drift.length) sync(drift.map(resolveUpstream), originalLock, config.agent)
  const lock: SkillLock = JSON.parse(readLock() ?? '{}')
  logger.success(`Skills match the pnpm lockfile (${pairs.map(({ name }) => `${name}@${lock.skills?.[name]?.ref}`).join(', ')})`)
}

function defineSkillsCommand(mode: 'check' | 'sync', description: string) {
  return defineCommand({
    meta: { name: mode, description },
    args: {
      config: {
        type: 'string',
        description: 'Path to the skills config relative to the workspace root, or an absolute path',
        required: true,
      },
    },
    run({ args, rawArgs }) {
      try {
        const [option] = rawArgs
        const hasConfigOption = option === '--config' ? rawArgs.length === 2 :
          option?.startsWith('--config=') && rawArgs.length === 1
        if (!hasConfigOption || typeof args.config !== 'string' || !args.config.trim()) {
          throw new Error('Pass --config <file> once. Use --help for usage.')
        }
        run(mode, args.config)
      } catch (error) {
        logger.error(error instanceof Error ? error.message : error)
        process.exitCode = 1
      }
    },
  })
}

const main = defineCommand({
  meta: {
    name: `node ${relative(root, import.meta.filename)}`,
    description: 'Keep vendored skills aligned with the pnpm lockfile',
  },
  setup({ rawArgs }) {
    if (rawArgs[0]?.startsWith('-')) throw new Error('Specify check or sync before its options')
  },
  subCommands: {
    check: defineSkillsCommand('check', 'Check whether vendored skills match the locked dependency versions'),
    sync: defineSkillsCommand('sync', 'Update vendored skills to match the locked dependency versions'),
  },
})

await runMain(main)
