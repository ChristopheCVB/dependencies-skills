#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createConsola } from 'consola'
import type { AgentInfo } from 'skills'
import { createBunAdapter } from './bun.js'
import { isRecord, readConfig, readJsonObject, selectManager, type Config, type Mapping } from './config.js'
import { findBundledSkill, locateNodeModule } from './installed.js'
import { createPnpmAdapter } from './pnpm.js'
import { dependencyDeclaration, selectProjects, type ManagerAdapter } from './project.js'

interface TagCandidate {
  name: string
  commit?: string
}
type SkillPair = Mapping & { tags: TagCandidate[] }
type ResolvedSkill = SkillPair & { tag: string; commit: string }
interface SkillLock {
  version: 1 | 2
  skills: Record<string, { source: string; ref?: string; commit?: string; computedHash?: string }>
}
interface InstalledSkill {
  name: string
  path: string | null
  status: string
}

const logger = createConsola().withTag('dependencies-skills')
const root = process.cwd()
const lockfile = 'skills-lock.json'
const skillsDirectory = '.agents/skills'
const skillsCli = fileURLToPath(import.meta.resolve('skills/bin/cli.mjs'))
const fullCommit = /^[a-f0-9]{40}$/
const packageVersion = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i

function isGitTag(tag: string) {
  return /^[\w./@+-]+$/.test(tag) &&
    spawnSync('git', ['check-ref-format', `refs/tags/${tag}`], { stdio: 'ignore' }).status === 0
}

async function resolvePairs(config: Config, manifest: Record<string, unknown>, adapter: ManagerAdapter): Promise<SkillPair[]> {
  const projects = selectProjects(root, manifest, config.projects, adapter.workspacePatterns)
  const pairs: SkillPair[] = []
  for (const mapping of config.mappings) {
    const matches = []
    for (const project of projects) {
      const declaration = dependencyDeclaration(project, mapping.dependency)
      if (declaration) matches.push({ project, declaration, locked: await adapter.resolve(project, declaration) })
    }

    const { dependency, gitTag, name } = mapping
    const version = matches[0]?.locked.version
    if (!version) throw new Error(`No locked version for ${dependency} in the selected projects`)
    if (matches.some(({ locked }) => locked.version !== version)) {
      const versions = matches.map(({ project, locked }) => `${project.name} at ${locked.version}`)
      throw new Error(`Conflicting versions of ${dependency}: ${versions.join(', ')}`)
    }
    if (!packageVersion.test(version)) throw new Error(`${dependency} has an unsupported package version: ${version}`)

    for (const { project, declaration, locked } of matches) {
      const installedPath = adapter.locateInstalled ?
        adapter.locateInstalled(project, declaration) : locateNodeModule(project.path, dependency)
      if (!installedPath) {
        if (declaration.group === 'optionalDependencies') {
          logger.warn(`Optional dependency ${dependency}@${version} is omitted in ${project.name}.`)
          continue
        }
        throw new Error(`Missing installed dependency ${dependency}@${version} in ${project.name}. Reinstall dependencies from the lockfile.`)
      }

      const installed = readJsonObject(join(installedPath, 'package.json'))
      if (installed.version !== version || installed.name !== (locked.packageName ?? dependency)) {
        throw new Error(`Installed package for ${dependency} in ${project.name} is ${String(installed.name)}@${String(installed.version)}; expected ${locked.packageName ?? dependency}@${version}. Reinstall dependencies from the lockfile.`)
      }
      const bundled = findBundledSkill(installedPath, name)
      if (bundled) {
        throw new Error(`${dependency}@${version} in ${project.name} already ships ${name} at ${bundled}. Remove the mapping and use npx skills sync.`)
      }
    }

    const tags = gitTag === undefined ? [`v${version}`, version] : [gitTag.replaceAll('{version}', version)]
    for (const tag of tags) {
      if (!isGitTag(tag)) throw new Error(`Invalid Git tag for ${dependency}: ${tag}`)
    }
    pairs.push({ ...mapping, tags: tags.map((tag) => ({ name: tag })) })
  }
  return pairs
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
    if (commit && fullCommit.test(commit) && (!lockedCommit || commit === lockedCommit)) return { ...pair, tag: name, commit }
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

function findDrift(pairs: ResolvedSkill[], cwd: string, lock: SkillLock) {
  const installed: InstalledSkill[] = JSON.parse(runSkills(['list', '--json'], cwd))
  return pairs.filter(({ name, source, tag, commit }) => {
    const entry = Object.hasOwn(lock.skills, name) ? lock.skills[name] : undefined
    return typeof entry?.source !== 'string' || entry.source.toLowerCase() !== source.toLowerCase() ||
      entry.ref !== tag ||
      entry.commit !== commit ||
      !/^[a-f0-9]{64}$/.test(entry.computedHash ?? '') ||
      !installed.some((skill) => skill.name === name && skill.status === 'tracked' &&
        skill.path !== null && resolve(cwd, skill.path) === join(cwd, skillsDirectory, name))
  })
}

function parseLock(contents?: string): SkillLock {
  if (contents === undefined) return { version: 2, skills: {} }
  const lock: unknown = JSON.parse(contents)
  if (!isRecord(lock) || (lock.version !== 1 && lock.version !== 2) || !isRecord(lock.skills)) {
    throw new Error('Invalid skills-lock.json. Expected a version 1 or 2 lock with a skills object.')
  }
  return { ...lock, version: lock.version, skills: lock.skills as SkillLock['skills'] }
}

function readLock() {
  return existsSync(join(root, lockfile)) ? readFileSync(join(root, lockfile), 'utf8') : undefined
}

// Vercel Skills version 1 hashes file paths and raw bytes. Preserve unrelated
// entries and their hash format when updating a consumer still on that version.
function legacySkillHash(directory: string) {
  function collect(path: string, prefix = ''): string[] {
    return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
      const file = prefix + entry.name
      if (entry.isFile()) return [file]
      if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
        return collect(join(path, entry.name), `${file}/`)
      }
      return []
    })
  }
  const hash = createHash('sha256')
  for (const file of collect(directory).sort((a, b) => a.localeCompare(b))) {
    hash.update(file).update(readFileSync(join(directory, file)))
  }
  return hash.digest('hex')
}

function sync(pairs: ResolvedSkill[], originalLock: string | undefined, agent: AgentInfo) {
  // Stage all downloads before replacing any installed skill or the shared lockfile.
  const staging = mkdtempSync(join(root, '.skills-sync-'))
  const replaced: { target: string; backup: string; hadSkill: boolean }[] = []
  const mutexPath = join(root, `${lockfile}.lock`)
  let mutex: number | undefined
  let canCleanStaging = true
  try {
    const stagedSkills = join(staging, skillsDirectory)
    const agentSkills = join(staging, agent.projectSkillsDir)
    if (agentSkills !== stagedSkills) mkdirSync(stagedSkills, { recursive: true })
    for (const { name, source, tag, commit } of pairs) {
      logger.info(`Installing ${name} from ${source} at ${tag} for ${agent.id}`)
      runSkills(['add', `${source}@${commit}`, '--skill', name, '--agent', agent.id, '--yes', '--quiet'], staging)
      if (agentSkills !== stagedSkills) renameSync(join(agentSkills, name), join(stagedSkills, name))
    }

    const stagedLock = parseLock(readFileSync(join(staging, lockfile), 'utf8'))
    // Install the resolved commit so namespaced tags can't be parsed as skill selectors.
    for (const { name, tag, commit } of pairs) {
      const entry = stagedLock.skills[name]
      if (entry?.commit !== commit || entry.ref !== commit) throw new Error(`Could not install ${name} at ${tag}`)
      entry.ref = tag
    }
    writeFileSync(join(staging, lockfile), `${JSON.stringify(stagedLock, null, 2)}\n`)
    const drift = findDrift(pairs, staging, stagedLock)
    if (drift.length) {
      throw new Error(`Could not install ${drift.map(({ name, tag }) => `${name} at ${tag}`).join(', ')}`)
    }
    const nextLock = parseLock(originalLock)
    for (const { name } of pairs) {
      const entry = stagedLock.skills[name]
      if (nextLock.version === 1) entry.computedHash = legacySkillHash(join(stagedSkills, name))
      nextLock.skills[name] = entry
    }
    writeFileSync(join(staging, lockfile), `${JSON.stringify(nextLock, null, 2)}\n`)
    try {
      mutex = openSync(mutexPath, 'wx')
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') {
        throw new Error('Another process is updating skills-lock.json. Rerun sync after it finishes.', { cause: error })
      }
      throw error
    }
    if (readLock() !== originalLock) {
      throw new Error('skills-lock.json changed during sync. Rerun sync with the same config.')
    }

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
    try {
      if (mutex !== undefined) {
        closeSync(mutex)
        rmSync(mutexPath, { force: true })
      }
    } finally {
      if (canCleanStaging) rmSync(staging, { recursive: true, force: true })
    }
  }
}

async function run(mode: 'check' | 'sync', configPath: string, managerOverride?: string) {
  logger.start(mode === 'check' ? `Checking skills using ${configPath}` : `Syncing skills using ${configPath}`)
  const config = readConfig(configPath)
  const manifest = readJsonObject(join(root, 'package.json'))
  const { manager, path } = selectManager(root, manifest, managerOverride)
  if (manager !== 'pnpm' && manager !== 'bun') throw new Error(`Unsupported package manager lockfile format for ${manager}`)
  const adapter = manager === 'bun' ? createBunAdapter(path) : createPnpmAdapter(root, path)
  const pairs = (await resolvePairs(config, manifest, adapter)).map(resolveUpstream)
  logger.info(`Comparing ${pairs.length} mapped skills with the ${manager} lockfile`)
  const originalLock = readLock()
  const lock = parseLock(originalLock)
  const drift = findDrift(pairs, root, lock)

  if (drift.length && mode === 'check') {
    for (const { dependency, name, source, tag } of drift) {
      logger.warn(`${name} for ${dependency} is out of sync with ${source} (${tag})`)
    }
    logger.warn('Run sync with the same config and commit the skill files and skills-lock.json.')
    return 1
  }
  if (drift.length) sync(drift, originalLock, config.agent)
  logger.success(`Skills match the ${manager} lockfile (${pairs.map(({ name, tag }) => `${name}@${tag}`).join(', ')})`)
  return 0
}

const usage = `Usage: dependencies-skills <check|sync> [--config <path>] [--package-manager <manager>]

check    Report drift without changing the workspace
sync     Update mapped skills and skills-lock.json

--config <path>               Config relative to the project root or an absolute path
                              (default: dependencies-skills.json)
--package-manager <manager>   Override package manager selection
-h, --help                    Show usage
-v, --version                 Show the installed version`

function main() {
  const { values, positionals, tokens } = parseArgs({
    options: {
      config: { type: 'string' },
      'package-manager': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
    allowPositionals: true,
    tokens: true,
  })
  const options = tokens.flatMap((token) => token.kind === 'option' ? [token.name] : [])
  if (new Set(options).size !== options.length) throw new Error('Each option may be supplied once. Use --help for usage.')
  const [mode] = positionals
  if (positionals.length > 1 || (mode !== undefined && mode !== 'check' && mode !== 'sync')) {
    throw new Error('Expected check or sync. Use --help for usage.')
  }
  if (values.help || (!mode && !options.length)) {
    process.stdout.write(`${usage}\n`)
    return 0
  }
  if (values.version && !mode && options.length === 1) {
    const { version } = readJsonObject(fileURLToPath(new URL('../package.json', import.meta.url)))
    process.stdout.write(`${String(version)}\n`)
    return 0
  }
  if (!mode || values.version) throw new Error('Expected check or sync. Use --help for usage.')
  const config = values.config ?? 'dependencies-skills.json'
  if (!config.trim()) throw new Error('Expected a nonempty --config path.')
  return run(mode, resolve(root, config), values['package-manager'])
}

try {
  process.exitCode = await main()
} catch (error) {
  logger.error(error instanceof Error ? error.message : error)
  process.exitCode = 2
}
