import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { fixtureTimeout } from '../fixtures/fixture-timeout.js'
import { runFixtureCommand, runPackedCli } from '../fixtures/packed-cli.js'

const yarnCli = createRequire(import.meta.url).resolve('yarn/bin/yarn.js')
const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-yarn-classic-test-'))
const upstream = join(temporary, 'upstream')
const source = 'https://git.example.test/fixtures/math.git'
const dependency = 'is-number'
const gitDependency = '@example/math'
const skill = 'math-guide'
const versions = ['6.0.0', '7.0.0']
const commits = new Map<string, string>()
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: source,
  YARN_CACHE_FOLDER: join(temporary, 'yarn-cache'),
  npm_config_cache: join(temporary, 'npm-cache'),
}
let newerCommit: string

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: upstream, encoding: 'utf8' }).trim()
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function document(version: string, name = skill) {
  return `---\nname: ${name}\ndescription: Example math guide\n---\n\nGuide for version ${version}.\n`
}

function call(cwd: string, bin: string, args: string[]) {
  return runFixtureCommand(cwd, bin, args, env)
}

function cli(root: string, ...args: string[]) {
  return runPackedCli(root, args, env)
}

function configure(
  root: string,
  projects: string[],
  mapping: { dependency: string; name: string; source?: string } = {
    dependency,
    name: skill,
    source,
  },
) {
  writeJson(join(root, 'dependencies-skills.json'), { projects, mappings: [mapping] })
}

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map(entry => {
      const file = join(entry.parentPath, entry.name)
      const content = entry.isSymbolicLink()
        ? readlinkSync(file)
        : entry.isFile()
          ? readFileSync(file).toString('base64')
          : null
      return { file, content }
    })
    .sort((a, b) => a.file.localeCompare(b.file))
}

function install(root: string, ...flags: string[]) {
  const installed = call(root, process.execPath, [
    yarnCli,
    'install',
    '--registry',
    'https://registry.npmjs.org',
    '--ignore-scripts',
    '--non-interactive',
    ...flags,
  ])
  expect(installed.status, installed.output).toBe(0)
}

beforeAll(() => {
  const skillDirectory = join(upstream, 'skills', skill)
  mkdirSync(skillDirectory, { recursive: true })
  mkdirSync(join(upstream, 'dist/skills', 'bundled-directory'), { recursive: true })
  writeFileSync(join(upstream, '.gitattributes'), '/skills export-ignore\n')
  git('init', '-q')
  for (const version of versions) {
    writeJson(join(upstream, 'package.json'), { name: gitDependency, version })
    writeFileSync(
      join(upstream, 'dist/skills', 'bundled-directory', 'SKILL.md'),
      document(version, 'another-guide'),
    )
    writeFileSync(join(skillDirectory, 'SKILL.md'), document(version))
    git('add', '.')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      `Add ${version} skill`,
    )
    commits.set(version, git('rev-parse', 'HEAD'))
    git('tag', `v${version}`)
  }
  git('branch', 'fixture-ref')
  writeFileSync(join(skillDirectory, 'SKILL.md'), document('a later commit of 7.0.0'))
  git('add', '.')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Update the guide',
  )
  newerCommit = git('rev-parse', 'HEAD')
}, fixtureTimeout(30_000))

afterAll(() => rmSync(temporary, { recursive: true, force: true }))

it(
  'checks and syncs Classic workspace registry skills from grouped and distinct descriptors',
  () => {
    const root = join(temporary, 'Yarn Classic registry consumer')
    const same = join(root, 'packages/first')
    const different = join(root, 'packages/second')
    mkdirSync(same, { recursive: true })
    mkdirSync(different, { recursive: true })
    writeJson(join(root, 'package.json'), {
      name: 'fixture-root',
      packageManager: 'yarn@1.22.22',
      private: true,
      workspaces: ['packages/*'],
      dependencies: { [dependency]: '^7.0.0' },
    })
    writeJson(join(same, 'package.json'), {
      name: '@example/shared',
      version: '1.0.0',
      devDependencies: { [dependency]: '7.0.0' },
    })
    writeJson(join(different, 'package.json'), {
      name: '@example/different',
      version: '1.0.0',
      optionalDependencies: { [dependency]: '6.0.0' },
    })
    install(root)
    install(root, '--frozen-lockfile')
    const lock = join(root, 'yarn.lock')
    const originalLock = readFileSync(lock, 'utf8')
    expect(originalLock).toMatch(/is-number@7\.0\.0, is-number@\^7\.0\.0:/)
    expect(originalLock).toMatch(/resolved "https:.*\.tgz#[a-f0-9]{40}"/)

    const installed = join(root, 'node_modules', dependency)
    const linked = join(temporary, 'linked registry package')
    renameSync(installed, linked)
    symlinkSync(linked, installed, 'junction')
    rmSync(join(root, 'node_modules', '.yarn-integrity'))

    configure(root, ['.', '@example/shared', 'packages/first'])
    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    const sharedLock = join(root, 'skills-lock.json')
    const unrelated = { source: 'example/unrelated', commit: 'a'.repeat(40) }
    writeJson(sharedLock, { version: 2, skills: { unrelated } })
    for (const version of ['7.0.0', '6.0.0']) {
      if (version === '6.0.0') configure(root, ['packages/second'])

      const before = snapshot(root)
      const drift = cli(root, 'check')
      expect(drift.status, drift.output).toBe(1)
      expect(drift.output).toContain(`v${version}`)
      expect(snapshot(root)).toEqual(before)

      const synced = cli(root, 'sync')
      expect(synced.status, synced.output).toBe(0)
      expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(document(version))
      expect(JSON.parse(readFileSync(sharedLock, 'utf8')).skills).toMatchObject({
        unrelated,
        [skill]: {
          source,
          ref: `v${version}`,
          commit: commits.get(version),
          computedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      })
      expect(readFileSync(lock, 'utf8')).toBe(originalLock)

      const after = snapshot(root)
      const recheck = cli(root, 'check')
      expect(recheck.status, recheck.output).toBe(0)
      expect(snapshot(root)).toEqual(after)
    }

    configure(root, ['.', '@example/different'])
    const before = snapshot(root)
    const conflict = cli(root, 'sync')
    expect(conflict.status, conflict.output).toBe(2)
    expect(conflict.output).toContain(
      'Conflicting versions of is-number: fixture-root at 7.0.0, @example/different at 6.0.0',
    )
    expect(snapshot(root)).toEqual(before)

    configure(root, ['@example/shared'])
    const nested = join(same, 'node_modules', dependency)
    mkdirSync(nested, { recursive: true })
    const beforeMissingManifest = snapshot(root)
    const missingManifest = cli(root, 'check')
    expect(missingManifest.status, missingManifest.output).toBe(2)
    expect(missingManifest.output).toContain(
      'Missing installed manifest for is-number in @example/shared. Reinstall dependencies from the lockfile.',
    )
    expect(snapshot(root)).toEqual(beforeMissingManifest)

    writeJson(join(nested, 'package.json'), { name: dependency, version: '6.0.0' })
    const beforeMismatch = snapshot(root)
    const mismatch = cli(root, 'check')
    expect(mismatch.status, mismatch.output).toBe(2)
    expect(mismatch.output).toContain('is is-number@6.0.0; expected is-number@7.0.0')
    expect(snapshot(root)).toEqual(beforeMismatch)
    rmSync(nested, { recursive: true })

    const linkedSkill = join(temporary, 'linked skill directory')
    mkdirSync(linkedSkill)
    writeFileSync(join(linkedSkill, 'SKILL.md'), document('linked package'))
    mkdirSync(join(linked, 'skills'))
    symlinkSync(linkedSkill, join(linked, 'skills', 'different-folder-name'), 'junction')
    const beforeBundled = snapshot(root)
    const bundled = cli(root, 'sync')
    expect(bundled.status, bundled.output).toBe(2)
    expect(bundled.output).toContain(
      'already ships math-guide at skills/different-folder-name/SKILL.md',
    )
    expect(snapshot(root)).toEqual(beforeBundled)

    rmSync(installed, { recursive: true })
    const beforeMissing = snapshot(root)
    const missing = cli(root, 'check')
    expect(missing.status, missing.output).toBe(2)
    expect(missing.output).toContain(
      'Missing installed dependency is-number@7.0.0 in @example/shared.',
    )
    expect(snapshot(root)).toEqual(beforeMissing)

    rmSync(join(different, 'node_modules', dependency), { recursive: true })
    configure(root, ['@example/different'])
    const beforeOptional = snapshot(root)
    const omitted = cli(root, 'check')
    expect(omitted.status, omitted.output).toBe(0)
    expect(omitted.output).toContain(
      'Optional dependency is-number@6.0.0 is omitted in @example/different.',
    )
    expect(snapshot(root)).toEqual(beforeOptional)

    const manifestPath = join(root, 'package.json')
    writeJson(manifestPath, {
      ...JSON.parse(readFileSync(manifestPath, 'utf8')),
      packageManager: 'yarn@4.19.0',
    })
    const beforeWrongFormat = snapshot(root)
    const wrongFormat = cli(root, 'check')
    expect(wrongFormat.status, wrongFormat.output).toBe(2)
    expect(wrongFormat.output).toContain('Yarn lockfile format does not match')
    expect(snapshot(root)).toEqual(beforeWrongFormat)
  },
  fixtureTimeout(120_000),
)

it(
  'syncs the exact Classic Git commit even after the requested branch moves',
  () => {
    const root = join(temporary, 'Yarn Classic Git consumer')
    const member = join(root, 'packages/math')
    mkdirSync(member, { recursive: true })
    writeJson(join(root, 'package.json'), {
      name: 'fixture-root',
      private: true,
      workspaces: ['packages/*'],
      dependencies: { [gitDependency]: `git+${source}#${newerCommit}` },
    })
    const commit = commits.get('7.0.0')
    const declaration = `git+${source}#fixture-ref`
    writeJson(join(member, 'package.json'), {
      name: '@example/member',
      version: '1.0.0',
      dependencies: { [gitDependency]: declaration },
    })
    install(root)
    install(root, '--frozen-lockfile')
    const lock = join(root, 'yarn.lock')
    const originalLock = readFileSync(lock, 'utf8')
    expect(originalLock).toContain(`#${commit}`)
    git('branch', '-f', 'fixture-ref', newerCommit)
    configure(root, ['@example/member'], { dependency: gitDependency, name: skill })

    const before = snapshot(root)
    const drift = cli(root, 'check')
    expect(drift.status, drift.output).toBe(1)
    expect(drift.output).toContain(commit)
    expect(snapshot(root)).toEqual(before)

    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    const sharedLock = join(root, 'skills-lock.json')
    const synced = cli(root, 'sync')
    expect(synced.status, synced.output).toBe(0)
    expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(document('7.0.0'))
    expect(JSON.parse(readFileSync(sharedLock, 'utf8')).skills[skill]).toMatchObject({
      source,
      ref: commit,
      commit,
    })
    expect(readFileSync(lock, 'utf8')).toBe(originalLock)

    const after = snapshot(root)
    const recheck = cli(root, 'check')
    expect(recheck.status, recheck.output).toBe(0)
    expect(snapshot(root)).toEqual(after)

    configure(root, ['packages/math'], { dependency: gitDependency, name: 'another-guide' })
    const bundledBefore = snapshot(root)
    const bundled = cli(root, 'sync')
    expect(bundled.status, bundled.output).toBe(2)
    expect(bundled.output).toContain(
      'already ships another-guide at dist/skills/bundled-directory/SKILL.md',
    )
    expect(snapshot(root)).toEqual(bundledBefore)

    configure(root, ['.', '@example/member'], { dependency: gitDependency, name: skill })
    const beforeConflict = snapshot(root)
    const conflict = cli(root, 'sync')
    expect(conflict.status, conflict.output).toBe(2)
    expect(conflict.output).toContain(
      `Conflicting Git resolutions of ${gitDependency}: fixture-root at ${source}#${newerCommit}, @example/member at ${source}#${commit}`,
    )
    expect(snapshot(root)).toEqual(beforeConflict)

    const docs = join(temporary, 'Separate skills repository')
    const docsSource = pathToFileURL(docs).href
    const docsGit = (...args: string[]) =>
      execFileSync('git', args, { cwd: docs, encoding: 'utf8' }).trim()
    mkdirSync(join(docs, 'skills', skill), { recursive: true })
    docsGit('init', '-q')
    const docsDocument = document('7.0.0 from the separate repository')
    writeFileSync(join(docs, 'skills', skill, 'SKILL.md'), docsDocument)
    docsGit('add', '.')
    docsGit(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Add separate guide',
    )
    docsGit('tag', 'v7.0.0')

    configure(root, ['.', '@example/member'], {
      dependency: gitDependency,
      name: skill,
      source: docsSource,
    })
    const separate = cli(root, 'sync')
    expect(separate.status, separate.output).toBe(0)
    expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(docsDocument)
    expect(JSON.parse(readFileSync(sharedLock, 'utf8')).skills[skill]).toMatchObject({
      source: docsSource,
      ref: 'v7.0.0',
      commit: docsGit('rev-parse', 'HEAD'),
    })
    expect(readFileSync(lock, 'utf8')).toBe(originalLock)

    const statePath = join(root, 'node_modules/.yarn-integrity')
    const originalState = readFileSync(statePath, 'utf8')
    for (const [specifier, expected, stale] of [
      [`git+${source}#${newerCommit}`, newerCommit, commit],
      [declaration, commit, newerCommit],
    ]) {
      const state = JSON.parse(originalState)
      const descriptor = `${gitDependency}@${specifier}`
      state.lockfileEntries[descriptor] = state.lockfileEntries[descriptor].replace(
        `#${expected}`,
        `#${stale}`,
      )
      writeJson(statePath, state)
      const beforeStale = snapshot(root)
      const check = cli(root, 'check')
      expect(check.status, check.output).toBe(2)
      expect(check.output).toContain(`does not match locked Git commit ${expected}`)
      expect(snapshot(root)).toEqual(beforeStale)
    }
  },
  fixtureTimeout(120_000),
)
