import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { fixtureTimeout } from '../fixtures/fixture-timeout.js'
import { runFixtureCommand, runPackedCli } from '../fixtures/packed-cli.js'

const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-bun-test-'))
const upstream = join(temporary, 'upstream')
const gitUpstream = join(temporary, 'Git upstream')
const gitSource = 'http://127.0.0.1:6789/Team/Example.git'
const archiveSource = 'example/archive'
const source = 'example/math'
const dependency = '@example/math'
const skill = 'math-guide'
const versions = ['6.0.0', '7.0.0']
const commits = new Map<string, string>()
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: `https://github.com/${source}.git`,
  GIT_CONFIG_KEY_1: `url.${pathToFileURL(gitUpstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_1: gitSource,
  BUN_INSTALL_CACHE_DIR: join(temporary, 'bun-cache'),
  npm_config_cache: join(temporary, 'npm-cache'),
}

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: upstream, encoding: 'utf8' }).trim()
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function document(version: string) {
  return `---\nname: ${skill}\ndescription: Example math guide\n---\n\nGuide for version ${version}.\n`
}

function call(cwd: string, bin: string, args: string[]) {
  return runFixtureCommand(cwd, bin, args, env)
}

function cli(root: string, ...args: string[]) {
  return runPackedCli(root, args, env)
}

function configure(root: string, projects: string[]) {
  writeJson(join(root, 'dependencies-skills.json'), {
    projects,
    mappings: [{ dependency, name: skill, source }],
  })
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

function consumer(name: string, linker = 'hoisted') {
  const root = join(temporary, name)
  const hoisted = join(root, 'packages/one')
  const nested = join(root, 'packages/two')
  mkdirSync(hoisted, { recursive: true })
  mkdirSync(nested, { recursive: true })
  writeJson(join(root, 'package.json'), {
    name: 'fixture-root',
    private: true,
    workspaces: ['packages/*'],
    dependencies: { [dependency]: 'npm:is-number@7.0.0' },
  })
  writeJson(join(hoisted, 'package.json'), {
    name: '@example/hoisted',
    devDependencies: { [dependency]: 'npm:is-number@7.0.0' },
  })
  writeJson(join(nested, 'package.json'), {
    name: '@example/nested',
    optionalDependencies: { [dependency]: 'npm:is-number@6.0.0' },
  })
  const bun = process.env.DEPENDENCIES_SKILLS_TEST_BUN ?? 'bun'
  writeFileSync(join(root, 'bunfig.toml'), `[install]\nlinker = "${linker}"\n`)
  const args = ['install', '--ignore-scripts', '--save-text-lockfile']
  const lock = call(root, bun, [...args, '--lockfile-only'])
  expect(lock.status, lock.output).toBe(0)
  const install = call(root, bun, [...args, '--frozen-lockfile'])
  expect(install.status, install.output).toBe(0)
  return { root, nested }
}

beforeAll(() => {
  mkdirSync(join(upstream, 'skills', skill), { recursive: true })
  git('init', '-q')
  for (const version of versions) {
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
}, fixtureTimeout(30_000))

afterAll(() => rmSync(temporary, { recursive: true, force: true }))

it.each(['hoisted', 'isolated'])(
  'checks and syncs Bun workspace skills with the %s linker',
  linker => {
    const { root } = consumer(`Bun ${linker} workspace consumer`, linker)
    configure(root, ['.', '@example/hoisted'])

    const managerLock = join(root, 'bun.lock')
    const originalLock = readFileSync(managerLock, 'utf8')
    expect(originalLock).toContain('"@example/nested/@example/math": ["is-number@6.0.0"')
    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    const sharedLock = join(root, 'skills-lock.json')
    for (const version of ['7.0.0', '6.0.0']) {
      if (version === '6.0.0') configure(root, ['packages/two'])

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

      const after = snapshot(root)
      const recheck = cli(root, 'check')
      expect(recheck.status, recheck.output).toBe(0)
      expect(snapshot(root)).toEqual(after)
    }
  },
  fixtureTimeout(120_000),
)

it(
  'reports an omitted nested optional dependency when a different root version is installed',
  () => {
    const { root, nested } = consumer('Bun omitted optional consumer')
    configure(root, ['@example/nested'])
    rmSync(join(nested, 'node_modules', dependency), { recursive: true })

    const omitted = cli(root, 'check')
    expect(omitted.status, omitted.output).toBe(1)
    expect(omitted.output).toContain(`Optional dependency ${dependency}@6.0.0 is omitted`)
  },
  fixtureTimeout(30_000),
)

it(
  'reports conflicting versions before inspecting installed dependencies',
  () => {
    const { root, nested } = consumer('Bun conflicting consumer')
    configure(root, ['.', '@example/nested'])
    rmSync(join(nested, 'node_modules', dependency), { recursive: true })

    const conflict = cli(root, 'check')
    expect(conflict.status, conflict.output).toBe(2)
    expect(conflict.output).toContain(
      `Conflicting versions of ${dependency}: fixture-root at 7.0.0, @example/nested at 6.0.0`,
    )
  },
  fixtureTimeout(30_000),
)

it(
  'applies bundled-skill detection to the matching installed Bun package',
  () => {
    const { root, nested } = consumer('Bun bundled consumer')
    configure(root, ['packages/two'])
    const rootPackage = join(root, 'node_modules', dependency)
    const nestedPackage = join(nested, 'node_modules', dependency)
    writeFileSync(join(rootPackage, 'SKILL.md'), document('7.0.0'))
    writeFileSync(
      join(nestedPackage, 'SKILL.md'),
      document('6.0.0').replace(skill, 'another-guide'),
    )

    const drift = cli(root, 'check')
    expect(drift.status, drift.output).toBe(1)
    writeFileSync(join(nestedPackage, 'SKILL.md'), document('6.0.0'))

    const bundled = cli(root, 'sync')
    expect(bundled.status, bundled.output).toBe(2)
    expect(bundled.output).toContain(
      `${dependency}@6.0.0 in @example/nested already ships ${skill}`,
    )
    expect(bundled.output).toContain('npx skills sync')
  },
  fixtureTimeout(30_000),
)

it(
  'reports unsupported Bun lockfile formats',
  () => {
    const root = join(temporary, 'Bun unsupported lockfile consumer')
    mkdirSync(root)
    writeJson(join(root, 'package.json'), { dependencies: { [dependency]: 'npm:is-number@7.0.0' } })
    configure(root, ['.'])
    writeFileSync(join(root, 'bun.lockb'), Buffer.from([0, 1, 2]))

    const binary = cli(root, 'check')
    expect(binary.status, binary.output).toBe(2)
    expect(binary.output).toContain('Unsupported Bun lockfile format: bun.lockb')

    writeFileSync(
      join(root, 'bun.lock'),
      '{ "lockfileVersion": 99, "workspaces": {}, "packages": {} }',
    )

    const unsupported = cli(root, 'check')
    expect(unsupported.status, unsupported.output).toBe(2)
    expect(unsupported.output).toContain(
      'Unsupported Bun lockfile format. Expected bun.lock version',
    )
  },
  fixtureTimeout(30_000),
)

it(
  'vendors the exact generic Bun Git lock after the declared tag moves',
  () => {
    const root = join(temporary, 'Bun generic Git consumer')
    const skillFile = join(gitUpstream, 'docs', skill, 'SKILL.md')
    const commitArgs = [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
    ]
    const gitFixture = (...args: string[]) =>
      execFileSync('git', args, { cwd: gitUpstream, encoding: 'utf8' }).trim()
    mkdirSync(join(gitUpstream, 'docs', skill), { recursive: true })
    gitFixture('init', '-q', '-b', 'main')
    writeJson(join(gitUpstream, 'package.json'), { name: dependency, version: '1.0.0' })
    writeFileSync(skillFile, document('first'))
    gitFixture('add', '.')
    gitFixture(...commitArgs, 'Add first skill')
    const pinned = gitFixture('rev-parse', 'HEAD')
    gitFixture('tag', 'moving')

    mkdirSync(root)
    writeJson(join(root, 'package.json'), {
      dependencies: { [dependency]: `git+${gitSource}#moving` },
    })
    writeJson(join(root, 'dependencies-skills.json'), {
      projects: ['.'],
      mappings: [{ dependency, name: skill }],
    })
    const bun = process.env.DEPENDENCIES_SKILLS_TEST_BUN ?? 'bun'
    const args = ['install', '--ignore-scripts', '--save-text-lockfile']
    const lock = call(root, bun, [...args, '--lockfile-only'])
    expect(lock.status, lock.output).toBe(0)
    const install = call(root, bun, [...args, '--frozen-lockfile'])
    expect(install.status, install.output).toBe(0)
    const installedPath = join(root, 'node_modules', dependency)
    const marker = join(installedPath, '.bun-tag')
    expect(readFileSync(marker, 'utf8')).toBe(pinned)

    writeFileSync(skillFile, document('second'))
    gitFixture('add', '.')
    gitFixture(...commitArgs, 'Update skill at the same package version')
    const later = gitFixture('rev-parse', 'HEAD')
    gitFixture('tag', '-f', 'moving')

    const before = snapshot(root)
    const drift = cli(root, 'check')
    expect(drift.status, drift.output).toBe(1)
    expect(drift.output).toContain(pinned)
    expect(snapshot(root)).toEqual(before)

    const sync = cli(root, 'sync')
    expect(sync.status, sync.output).toBe(0)
    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(document('first'))
    expect(
      JSON.parse(readFileSync(join(root, 'skills-lock.json'), 'utf8')).skills[skill],
    ).toMatchObject({
      source: gitSource,
      ref: pinned,
      commit: pinned,
    })

    const after = snapshot(root)
    const check = cli(root, 'check')
    expect(check.status, check.output).toBe(0)
    expect(snapshot(root)).toEqual(after)

    writeFileSync(marker, later)
    const stale = snapshot(root)
    const wrongCommit = cli(root, 'sync')
    expect(wrongCommit.status, wrongCommit.output).toBe(2)
    expect(wrongCommit.output).toContain('Reinstall dependencies from the lockfile')
    expect(snapshot(root)).toEqual(stale)
  },
  fixtureTimeout(60_000),
)

function archiveFixture(name: string) {
  const root = join(temporary, name)
  const archiveUpstream = join(temporary, name + ' upstream')
  const skillFile = join(archiveUpstream, 'docs', skill, 'SKILL.md')
  const installed = join(root, 'node_modules', dependency)
  const manifest = { name: dependency, version: '2.0.0' }
  const gitFixture = (...args: string[]) =>
    execFileSync('git', args, { cwd: archiveUpstream, encoding: 'utf8' }).trim()
  mkdirSync(join(archiveUpstream, 'docs', skill), { recursive: true })
  gitFixture('init', '-q', '-b', 'main')
  writeJson(join(archiveUpstream, 'package.json'), manifest)
  writeFileSync(skillFile, document('locked archive'))
  gitFixture('add', '.')
  gitFixture(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Add archive',
  )
  const commit = gitFixture('rev-parse', 'HEAD')
  const prefix = commit.slice(0, 7)
  const marker = `example-archive-${prefix}`
  const archive = join(archiveUpstream, 'github-archive.tar.gz')
  const archiveBytes = (object = commit, rootPrefix = marker) =>
    gzipSync(
      execFileSync('git', ['archive', '--format=tar', `--prefix=${rootPrefix}/`, object], {
        cwd: archiveUpstream,
      }),
    )
  const integrity = (bytes: Buffer) =>
    `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  const original = archiveBytes()
  writeFileSync(archive, original)
  const preload = join(archiveUpstream, 'github-transport.mjs')
  writeFileSync(
    preload,
    `
import { readFileSync } from 'node:fs'
const fetchOriginal = globalThis.fetch
globalThis.fetch = (input, ...options) => {
  const url = new URL(input)
  if (url.origin !== 'https://api.github.com') return fetchOriginal(input, ...options)
  const valid = url.pathname.startsWith(${JSON.stringify(`/repos/${archiveSource}/tarball/${prefix}`)})
  return Promise.resolve(valid ? new Response(readFileSync(${JSON.stringify(archive)})) : new Response(null, { status: 404 }))
}
`,
  )
  const archiveEnv = {
    ...env,
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_2: `url.${pathToFileURL(archiveUpstream).href}.insteadOf`,
    GIT_CONFIG_VALUE_2: `https://github.com/${archiveSource}.git`,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  }
  const command = (...args: string[]) => runPackedCli(root, args, archiveEnv)
  const lock = join(root, 'bun.lock')
  const markerFile = join(installed, '.bun-tag')
  mkdirSync(installed, { recursive: true })
  writeJson(join(installed, 'package.json'), manifest)
  writeFileSync(markerFile, marker)
  writeJson(join(root, 'dependencies-skills.json'), {
    projects: ['.'],
    mappings: [{ dependency, name: skill }],
  })
  const defaultRequest = `git+https://github.com/${archiveSource}.git#main`
  function writeLock(
    request = defaultRequest,
    digest: string | null = integrity(original),
    overrides?: object,
  ) {
    const declarations = { name: 'archive-consumer', dependencies: { [dependency]: request } }
    const row = [`${dependency}@github:${archiveSource}#${prefix}`, {}, marker]
    if (digest !== null) row.push(digest)
    writeJson(join(root, 'package.json'), declarations)
    writeJson(lock, {
      lockfileVersion: digest === null ? 1 : 2,
      workspaces: { '': declarations },
      overrides,
      packages: { [dependency]: row },
    })
  }
  writeLock()
  return {
    root,
    commit,
    installed,
    manifest,
    original,
    writeLock,
    command,
    archive,
    archiveBytes,
    integrity,
    gitFixture,
  }
}

it(
  'verifies a Bun GitHub archive and vendors from its exact commit',
  () => {
    const fixture = archiveFixture('Bun GitHub archive consumer')
    const {
      root,
      commit,
      installed,
      manifest,
      original,
      writeLock,
      command,
      archive,
      archiveBytes,
      integrity,
      gitFixture,
    } = fixture
    const initial = snapshot(root)
    const drift = command('check')
    expect(drift.status, drift.output).toBe(1)
    expect(drift.output).toContain(commit)
    expect(snapshot(root)).toEqual(initial)

    const sync = command('sync')
    expect(sync.status, sync.output).toBe(0)
    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(document('locked archive'))
    expect(
      JSON.parse(readFileSync(join(root, 'skills-lock.json'), 'utf8')).skills[skill],
    ).toMatchObject({
      source: archiveSource,
      ref: commit,
      commit,
    })

    const after = snapshot(root)
    const check = command('check')
    expect(check.status, check.output).toBe(0)
    expect(snapshot(root)).toEqual(after)

    writeLock(undefined, integrity(Buffer.from('different compressed bytes')))
    const badIntegrity = snapshot(root)
    const wrongDigest = command('sync')
    expect(wrongDigest.status, wrongDigest.output).toBe(2)
    expect(wrongDigest.output).toContain('archive integrity')
    expect(snapshot(root)).toEqual(badIntegrity)

    const noCommit = archiveBytes(gitFixture('rev-parse', `${commit}^{tree}`))
    writeFileSync(archive, noCommit)
    writeLock(undefined, integrity(noCommit))
    const header = command('check')
    expect(header.status, header.output).toBe(2)
    expect(header.output).toContain('archive commit')

    const unsafe = archiveBytes(commit, '../example-archive')
    writeFileSync(archive, unsafe)
    writeLock(undefined, integrity(unsafe))
    const unsafeArchive = command('check')
    expect(unsafeArchive.status, unsafeArchive.output).toBe(2)
    expect(unsafeArchive.output).toContain('archive manifest')

    writeFileSync(archive, original)
    const conflictingCommit = commit.slice(0, -1) + (commit.endsWith('0') ? '1' : '0')
    writeLock(`github:${archiveSource}#${conflictingCommit}`)
    const wrongCommit = command('check')
    expect(wrongCommit.status, wrongCommit.output).toBe(2)
    expect(wrongCommit.output).toContain('archive commit')

    writeLock()
    writeJson(join(installed, 'package.json'), { ...manifest, version: '9.9.9' })
    const stale = snapshot(root)
    const staleVersion = command('sync')
    expect(staleVersion.status, staleVersion.output).toBe(2)
    expect(staleVersion.output).toContain(
      'expected @example/math@2.0.0. Reinstall dependencies from the lockfile',
    )
    expect(snapshot(root)).toEqual(stale)
  },
  fixtureTimeout(60_000),
)

it(
  'requires independent matching full pins for short digestless Bun GitHub locks',
  () => {
    const { root, commit, writeLock, command } = archiveFixture('Bun GitHub legacy consumer')
    const pin = `github:${archiveSource}#${commit}`
    writeLock(pin, null, { [`${dependency}@^2.0.0`]: { '.': '1.0.0' } })
    const before = snapshot(root)
    const verified = command('check')
    expect(verified.status, verified.output).toBe(1)
    expect(verified.output).toContain(commit)
    expect(snapshot(root)).toEqual(before)

    const wrongCommit = (commit[0] === '0' ? '1' : '0') + commit.slice(1)
    for (const [request, overrides] of [
      [`github:${archiveSource}#main`],
      [`git+https://github.com/${archiveSource}.git#v2.0.0`],
      [`github:example/different#${commit}`],
      [`github:${archiveSource}#${wrongCommit}`],
      [pin, { [dependency]: `github:${archiveSource}#main` }],
      [pin, { 'archive-consumer': { [dependency]: `github:${archiveSource}#main` } }],
    ] as const) {
      writeLock(request, null, overrides)
      const unresolved = command('check')
      expect(unresolved.status, unresolved.output).toBe(2)
      expect(unresolved.output).toContain('Supply a full Git commit pin or regenerate bun.lock')
    }
  },
  fixtureTimeout(60_000),
)
