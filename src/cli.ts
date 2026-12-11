#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createConsola } from 'consola'
import { createBunAdapter } from './package-managers/bun.js'
import { runCli } from './commands.js'
import { readConfig, readJsonObject, selectManager, type Config, type Mapping } from './config.js'
import { gitTagCommits, type LockedGit } from './sources/git.js'
import { findBundledSkill, locateNodeModule } from './installed.js'
import { createNpmAdapter } from './package-managers/npm.js'
import { createPnpmAdapter } from './package-managers/pnpm.js'
import {
  dependencyDeclaration,
  exactPackageVersion,
  selectProjects,
  type ManagerAdapter,
} from './project.js'
import type { GitRepository } from './sources/repository.js'
import { inspectSkills, syncSkills, type SkillRevision } from './skills-store.js'
import { createYarnAdapter } from './package-managers/yarn.js'

type SkillPair = Pick<Mapping, 'dependency' | 'name'> & {
  repository: GitRepository
  tags: string[]
  pin?: LockedGit
}

const logger = createConsola().withTag('dependencies-skills')
const root = process.cwd()

function isGitTag(tag: string) {
  return (
    /^[\w./@+-]+$/.test(tag) &&
    spawnSync('git', ['check-ref-format', `refs/tags/${tag}`], { stdio: 'ignore' }).status === 0
  )
}

async function resolvePairs(
  config: Config,
  manifest: Record<string, unknown>,
  adapter: ManagerAdapter,
): Promise<SkillPair[]> {
  const projects = selectProjects(root, manifest, config.projects, adapter.workspacePatterns)
  const pairs: SkillPair[] = []
  for (const mapping of config.mappings) {
    const matches = []
    for (const project of projects) {
      const declaration = dependencyDeclaration(project, mapping.dependency)
      if (declaration)
        matches.push({ project, declaration, locked: await adapter.resolve(project, declaration) })
    }

    const { dependency, gitTag, name, source } = mapping
    const version = matches[0]?.locked.version
    if (!version) throw new Error(`No locked version for ${dependency} in the selected projects`)
    if (matches.some(({ locked }) => locked.version !== version)) {
      const versions = matches.map(({ project, locked }) => `${project.name} at ${locked.version}`)
      throw new Error(`Conflicting versions of ${dependency}: ${versions.join(', ')}`)
    }
    if (!exactPackageVersion.test(version))
      throw new Error(`${dependency} has an unsupported package version: ${version}`)

    const pin = matches[0].locked.git
    const requireMatchingPins =
      source === undefined ||
      matches.some(({ locked }) => locked.git?.repository.identity === source.identity)
    if (
      requireMatchingPins &&
      matches.some(
        ({ locked }) =>
          locked.git?.repository.identity !== pin?.repository.identity ||
          locked.git?.commit !== pin?.commit,
      )
    ) {
      const resolutions = matches.map(
        ({ project, locked }) =>
          `${project.name} at ${
            locked.git
              ? `${locked.git.repository.source}#${locked.git.commit}`
              : `registry version ${locked.version}`
          }`,
      )
      throw new Error(`Conflicting Git resolutions of ${dependency}: ${resolutions.join(', ')}`)
    }

    const repository = source ?? pin?.repository
    if (!repository)
      throw new Error(`A Git source is required for ${dependency} in the mapping for ${name}`)
    const repositoryPin = requireMatchingPins ? pin : undefined
    for (const { project, declaration, locked } of matches) {
      const installedPath = adapter.inspectInstalled
        ? undefined
        : adapter.locateInstalled
          ? adapter.locateInstalled(project, declaration)
          : locateNodeModule(project.path, dependency)
      const inspection = adapter.inspectInstalled?.(project, declaration, locked, name)
      const installed =
        inspection?.manifest ??
        (installedPath ? readJsonObject(join(installedPath, 'package.json')) : undefined)
      if (!installed) {
        if (declaration.group === 'optionalDependencies') {
          logger.warn(`Optional dependency ${dependency}@${version} is omitted in ${project.name}.`)
          continue
        }
        throw new Error(
          `Missing installed dependency ${dependency}@${version} in ${project.name}. Reinstall dependencies from the lockfile.`,
        )
      }

      if (installed.version !== version || installed.name !== (locked.packageName ?? dependency)) {
        throw new Error(
          `Installed package for ${dependency} in ${project.name} is ${String(installed.name)}@${String(installed.version)}; expected ${locked.packageName ?? dependency}@${version}. Reinstall dependencies from the lockfile.`,
        )
      }
      if (installedPath) adapter.verifyInstalled?.(project, declaration, locked, installedPath)
      const bundled =
        inspection?.bundledSkill ??
        (installedPath ? findBundledSkill(installedPath, name) : undefined)
      if (bundled) {
        throw new Error(
          `${dependency}@${version} in ${project.name} already ships ${name} at ${bundled}. Remove the mapping and use npx skills sync.`,
        )
      }
    }

    const tags =
      gitTag === undefined
        ? repositoryPin
          ? []
          : [`v${version}`, version]
        : [gitTag.replaceAll('{version}', version)]
    for (const tag of tags) {
      if (!isGitTag(tag)) throw new Error(`Invalid Git tag for ${dependency}: ${tag}`)
    }
    pairs.push({ dependency, name, repository, tags, pin: repositoryPin })
  }
  return pairs
}

function resolveUpstream({
  dependency,
  name,
  pin,
  repository,
  tags,
}: SkillPair): SkillRevision & { dependency: string } {
  if (pin && !tags.length)
    return { dependency, name, repository, ref: pin.commit, commit: pin.commit }

  const commits = gitTagCommits(repository, tags, root)
  for (const tag of tags) {
    const commit = commits.get(tag)
    if (!commit) continue
    if (pin && pin.commit !== commit) {
      throw new Error(
        `Git tag ${tag} for ${name} points to ${commit}, expected locked commit ${pin.commit}`,
      )
    }
    return { dependency, name, repository, ref: tag, commit }
  }
  throw new Error(
    `No matching Git tag for ${name} in ${repository.source} (tried ${tags.join(', ')})`,
  )
}

async function run(mode: 'check' | 'sync', configPath: string, managerOverride?: string) {
  logger.start(
    mode === 'check' ? `Checking skills using ${configPath}` : `Syncing skills using ${configPath}`,
  )
  const config = readConfig(configPath)
  const manifest = readJsonObject(join(root, 'package.json'))
  const { manager, path } = selectManager(root, manifest, managerOverride)
  const adapter = {
    bun: () => createBunAdapter(path),
    npm: () => createNpmAdapter(root, path),
    pnpm: () => createPnpmAdapter(root, path),
    yarn: () => createYarnAdapter(root, path, manifest),
  }[manager]()
  const pairs = (await resolvePairs(config, manifest, adapter)).map(resolveUpstream)
  logger.info(`Comparing ${pairs.length} mapped skills with the ${manager} lockfile`)
  const { originalLock, drift } = inspectSkills(root, pairs)

  if (drift.length && mode === 'check') {
    for (const { dependency, name, repository, ref } of drift) {
      logger.warn(`${name} for ${dependency} is out of sync with ${repository.source} (${ref})`)
    }
    logger.warn('Run sync with the same config and commit the skill files and skills-lock.json.')
    return 1
  }
  if (drift.length) syncSkills(root, drift, originalLock, config.agent.id)
  logger.success(
    `Skills match the ${manager} lockfile (${pairs.map(({ name, ref }) => `${name}@${ref}`).join(', ')})`,
  )
  return 0
}

try {
  process.exitCode = await runCli(process.argv.slice(2), root, run)
} catch (error) {
  logger.error(error instanceof Error ? error.message : error)
  process.exitCode = 2
}
