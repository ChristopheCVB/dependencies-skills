import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createConsola } from 'consola'
import { isRecord } from './config.js'
import { withPinnedGitRepository } from './sources/git.js'
import { gitRepository, type GitRepository } from './sources/repository.js'

export interface SkillRevision {
  name: string
  repository: GitRepository
  ref: string
  commit: string
}

interface SkillLock {
  version: 1 | 2
  skills: Record<
    string,
    {
      source: string
      sourceType?: string
      sourceUrl?: string
      ref?: string
      commit?: string
      computedHash?: string
    }
  >
}
interface InstalledSkill {
  name: string
  path: string | null
  status: string
}

const logger = createConsola().withTag('dependencies-skills')
const lockfile = 'skills-lock.json'
const skillsDirectory = '.agents/skills'
const skillsCli = fileURLToPath(import.meta.resolve('skills/bin/cli.mjs'))

function runSkills(args: string[], cwd: string) {
  return execFileSync(process.execPath, [skillsCli, ...args, '--no-config'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, DO_NOT_TRACK: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

function findDrift<T extends SkillRevision>(pairs: T[], cwd: string, lock: SkillLock) {
  const installed: InstalledSkill[] = JSON.parse(runSkills(['list', '--json'], cwd))
  return pairs.filter(({ name, repository, ref, commit }) => {
    const entry = Object.hasOwn(lock.skills, name) ? lock.skills[name] : undefined
    return (
      typeof entry?.source !== 'string' ||
      gitRepository(entry.source)?.identity !== repository.identity ||
      entry.ref !== ref ||
      entry.commit !== commit ||
      !/^[a-f0-9]{64}$/.test(entry.computedHash ?? '') ||
      !installed.some(
        skill =>
          skill.name === name &&
          skill.status === 'tracked' &&
          skill.path !== null &&
          resolve(cwd, skill.path) === join(cwd, skillsDirectory, name),
      )
    )
  })
}

function parseLock(contents?: string): SkillLock {
  if (contents === undefined) return { version: 2, skills: {} }
  const lock: unknown = JSON.parse(contents)
  if (!isRecord(lock) || (lock.version !== 1 && lock.version !== 2) || !isRecord(lock.skills)) {
    throw new Error(
      'Invalid skills-lock.json. Expected a version 1 or 2 lock with a skills object.',
    )
  }
  return { ...lock, version: lock.version, skills: lock.skills as SkillLock['skills'] }
}

function readLock(root: string) {
  return existsSync(join(root, lockfile)) ? readFileSync(join(root, lockfile), 'utf8') : undefined
}

export function inspectSkills<T extends SkillRevision>(root: string, pairs: T[]) {
  const originalLock = readLock(root)
  return { originalLock, drift: findDrift(pairs, root, parseLock(originalLock)) }
}

// Vercel Skills version 1 hashes file paths and raw bytes. Preserve unrelated
// entries and their hash format when updating a consumer still on that version.
function legacySkillHash(directory: string) {
  function collect(path: string, prefix = ''): string[] {
    return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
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

export function syncSkills(
  root: string,
  pairs: SkillRevision[],
  originalLock: string | undefined,
  agent: string,
) {
  // Stage all downloads before replacing any installed skill or the shared lockfile.
  const staging = mkdtempSync(join(root, '.skills-sync-'))
  const replaced: { target: string; backup: string; hadSkill: boolean }[] = []
  const mutexPath = join(root, `${lockfile}.lock`)
  let mutex: number | undefined
  let canCleanStaging = true
  try {
    const stagedSkills = join(staging, skillsDirectory)
    // Agent-specific copies can transform the source. Keep a canonical copy
    // whose contents match the provenance hash recorded by Skills.
    const agents = [...new Set(['universal', agent])]
    const stagedSources = new Map<string, string>()
    for (const { name, repository, ref, commit } of pairs) {
      logger.info(`Installing ${name} from ${repository.source} at ${ref} for ${agent}`)
      withPinnedGitRepository({ repository, commit }, directory => {
        const locator = pathToFileURL(directory).href
        runSkills(
          ['add', locator, '--skill', name, '--agent', ...agents, '--yes', '--quiet'],
          staging,
        )
        stagedSources.set(name, locator)
      })
    }

    const stagedLock = parseLock(readFileSync(join(staging, lockfile), 'utf8'))
    for (const { name, repository, ref, commit } of pairs) {
      const entry = stagedLock.skills[name]
      if (
        entry?.commit !== commit ||
        entry.ref !== undefined ||
        entry.source !== stagedSources.get(name)
      ) {
        throw new Error(`Could not install ${name} at ${ref}`)
      }
      entry.source = repository.source
      entry.sourceType = repository.github ? 'github' : 'git'
      if (repository.github) delete entry.sourceUrl
      else entry.sourceUrl = repository.source
      entry.ref = ref
    }
    writeFileSync(join(staging, lockfile), `${JSON.stringify(stagedLock, null, 2)}\n`)
    const drift = findDrift(pairs, staging, stagedLock)
    if (drift.length) {
      throw new Error(
        `Could not install ${drift.map(({ name, ref }) => `${name} at ${ref}`).join(', ')}`,
      )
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
        throw new Error(
          'Another process is updating skills-lock.json. Rerun sync after it finishes.',
          { cause: error },
        )
      }
      throw error
    }
    if (readLock(root) !== originalLock) {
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
