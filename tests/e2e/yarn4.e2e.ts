import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { fixtureTimeout } from '../fixtures/fixture-timeout.js'
import { runFixtureCommand, runPackedCli } from '../fixtures/packed-cli.js'

const yarnCli = createRequire(import.meta.url).resolve('@yarnpkg/cli-dist/bin/yarn.js')
const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-yarn4-test-'))
const upstream = join(temporary, 'upstream')
const source = 'https://git.example.test/fixtures/math.git'
const dependency = 'is-number'
const gitDependency = '@example/math'
const bundledSkill = 'another-guide'
const skill = 'math-guide'
const versions = ['6.0.0', '7.0.0']
const commits = new Map<string, string>()
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: source,
  YARN_ENABLE_GLOBAL_CACHE: '0',
  YARN_CACHE_FOLDER: join(temporary, 'yarn-cache'),
  YARN_GLOBAL_FOLDER: join(temporary, 'yarn-global'),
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

function install(root: string, linker: string) {
  writeFileSync(
    join(root, '.yarnrc.yml'),
    `nodeLinker: ${linker}\napprovedGitRepositories:\n  - "${source}"\n`,
  )
  for (const flags of [['--no-immutable'], ['--immutable']]) {
    const installed = call(root, process.execPath, [yarnCli, 'install', ...flags])
    expect(installed.status, installed.output).toBe(0)
  }
}

beforeAll(() => {
  const bundled = join(upstream, 'dist/skills', 'bundled-folder')
  mkdirSync(bundled, { recursive: true })
  mkdirSync(join(upstream, 'skills', skill), { recursive: true })
  git('init', '-q')
  for (const version of versions) {
    writeJson(join(upstream, 'package.json'), {
      name: gitDependency,
      version,
      files: ['dist'],
    })
    writeFileSync(join(bundled, 'SKILL.md'), document(version, bundledSkill))
    writeFileSync(join(upstream, 'skills', skill, 'SKILL.md'), document(version))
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
  writeFileSync(join(upstream, 'skills', skill, 'SKILL.md'), document('a later commit of 7.0.0'))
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

it.each(['node-modules', 'pnp'])(
  'checks and syncs Yarn workspace skills with the %s linker',
  linker => {
    const root = join(temporary, `Yarn ${linker} registry consumer`)
    const same = join(root, 'packages/first')
    const different = join(root, 'packages/second')
    mkdirSync(same, { recursive: true })
    mkdirSync(different, { recursive: true })
    writeJson(join(root, 'package.json'), {
      name: 'fixture-root',
      packageManager: 'yarn@4.19.0',
      private: true,
      workspaces: ['packages/*'],
      dependencies: { [dependency]: '^7.0.0' },
      dependenciesMeta: { 'is-number@6.0.0': { unplugged: true } },
      resolutions: { '@example/different/is-number': '6.0.0' },
    })
    writeJson(join(same, 'package.json'), {
      name: '@example/shared',
      devDependencies: { [dependency]: '7.0.0' },
    })
    writeJson(join(different, 'package.json'), {
      name: '@example/different',
      optionalDependencies: { [dependency]: '7.0.0' },
    })
    install(root, linker)
    const managerLock = join(root, 'yarn.lock')
    const originalLock = readFileSync(managerLock, 'utf8')
    expect(originalLock).toContain('"is-number@npm:7.0.0, is-number@npm:^7.0.0"')
    if (linker === 'pnp') {
      expect(existsSync(join(root, 'node_modules'))).toBe(false)
      const inspect = call(root, process.execPath, [
        '--require',
        join(root, '.pnp.cjs'),
        '--eval',
        'for (const project of process.argv.slice(1)) console.log(require("pnpapi").resolveToUnqualified("is-number", require("node:path").resolve(project) + require("node:path").sep))',
        '.',
        'packages/second',
      ])
      expect(inspect.status, inspect.output).toBe(0)
      const [zip, unplugged] = inspect.stdout.trim().split(/\r?\n/)
      expect(zip).toMatch(/is-number-npm-7\.0\.0-.*\.zip/)
      expect(unplugged).toMatch(/unplugged[/\\]is-number-npm-6\.0\.0-/)
    }

    rmSync(join(root, '.yarn/install-state.gz'))
    configure(root, ['.', '@example/shared'])
    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    const sharedLock = join(root, 'skills-lock.json')
    for (const version of ['7.0.0', '6.0.0']) {
      if (version === '6.0.0') configure(root, ['packages/second', '@example/different'])

      const before = snapshot(root)
      const drift = cli(root, 'check')
      expect(drift.status, drift.output).toBe(1)
      expect(drift.output).toContain(`v${version}`)
      expect(snapshot(root)).toEqual(before)

      const synced = cli(root, 'sync')
      expect(synced.status, synced.output).toBe(0)
      expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(document(version))
      expect(JSON.parse(readFileSync(sharedLock, 'utf8')).skills[skill]).toMatchObject({
        source,
        ref: `v${version}`,
        commit: commits.get(version),
        computedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      expect(readFileSync(managerLock, 'utf8')).toBe(originalLock)
      expect(existsSync(join(root, '.yarn/install-state.gz'))).toBe(false)

      const after = snapshot(root)
      const recheck = cli(root, 'check')
      expect(recheck.status, recheck.output).toBe(0)
      expect(snapshot(root)).toEqual(after)
    }
  },
  fixtureTimeout(120_000),
)

it.each(['node-modules', 'pnp'])(
  'syncs the locked Yarn Git commit with the %s linker',
  linker => {
    const root = join(temporary, `Yarn ${linker} Git consumer`)
    const member = join(root, 'packages/math')
    mkdirSync(member, { recursive: true })
    writeJson(join(root, 'package.json'), {
      name: 'fixture-root',
      private: true,
      workspaces: ['packages/*'],
    })
    const commit = commits.get('7.0.0')
    const writeMember = (pin: string | undefined) =>
      writeJson(join(member, 'package.json'), {
        name: '@example/member',
        dependencies: { [gitDependency]: `git+${source}#${pin}` },
      })
    writeMember(commit)
    install(root, linker)
    const managerLock = join(root, 'yarn.lock')
    expect(readFileSync(managerLock, 'utf8')).toContain(`#commit=${commit}`)
    configure(root, ['@example/member'], { dependency: gitDependency, name: skill })

    const before = snapshot(root)
    const drift = cli(root, 'check')
    expect(drift.status, drift.output).toBe(1)
    expect(drift.output).toContain(commit)
    expect(snapshot(root)).toEqual(before)

    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    const sharedLock = join(root, 'skills-lock.json')
    const unrelated = { source: 'example/unrelated', commit: 'a'.repeat(40) }
    writeJson(sharedLock, { version: 2, skills: { unrelated } })
    const synced = cli(root, 'sync')
    expect(synced.status, synced.output).toBe(0)
    expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(document('7.0.0'))
    expect(JSON.parse(readFileSync(sharedLock, 'utf8')).skills).toMatchObject({
      unrelated,
      [skill]: { source, ref: commit, commit },
    })
    const after = snapshot(root)
    const recheck = cli(root, 'check')
    expect(recheck.status, recheck.output).toBe(0)
    expect(snapshot(root)).toEqual(after)

    configure(root, ['packages/math'], { dependency: gitDependency, name: bundledSkill })
    const bundledBefore = snapshot(root)
    const bundled = cli(root, 'sync')
    expect(bundled.status, bundled.output).toBe(2)
    expect(bundled.output).toContain(
      `already ships ${bundledSkill} at dist/skills/bundled-folder/SKILL.md`,
    )
    expect(snapshot(root)).toEqual(bundledBefore)

    configure(root, ['@example/member'], { dependency: gitDependency, name: skill })
    writeMember(newerCommit)
    const lockUpdate = call(root, process.execPath, [
      yarnCli,
      'install',
      '--no-immutable',
      '--mode=update-lockfile',
    ])
    expect(lockUpdate.status, lockUpdate.output).toBe(0)
    expect(readFileSync(managerLock, 'utf8')).toContain(`#commit=${newerCommit}`)
    const staleBefore = snapshot(root)
    const stale = cli(root, 'check')
    expect(stale.status, stale.output).toBe(2)
    expect(stale.output).toContain(`does not match locked Git commit ${newerCommit}`)
    expect(snapshot(root)).toEqual(staleBefore)
  },
  fixtureTimeout(120_000),
)
