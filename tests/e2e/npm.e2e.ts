import { execFileSync } from 'node:child_process'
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
import { afterAll, beforeAll, expect, it } from 'vitest'
import { fixtureTimeout } from '../fixtures/fixture-timeout.js'
import { runFixtureCommand, runPackedCli } from '../fixtures/packed-cli.js'

const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-npm-test-'))
const upstream = join(temporary, 'upstream')
const source = 'example/math'
const dependency = '@example/math'
const skill = 'math-guide'
const versions = ['7.0.0', '6.0.0']
const commits = new Map<string, string>()
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: `https://github.com/${source}.git`,
  npm_config_cache: join(temporary, 'npm-cache'),
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function document(version: string) {
  return `---\nname: ${skill}\ndescription: Example math guide\n---\n\nGuide for version ${version}.\n`
}

function call(cwd: string, bin: string, args: string[], overrides = {}) {
  return runFixtureCommand(cwd, bin, args, { ...env, ...overrides })
}

function cli(root: string, ...args: string[]) {
  return runPackedCli(root, args, env)
}

function configure(
  root: string,
  projects: string[],
  mapping: Record<string, string> = { dependency, name: skill, source },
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

function workspaceConsumer(name: string, lockVersion: number, omitOptional = false) {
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
    [omitOptional ? 'optionalDependencies' : 'dependencies']: {
      [dependency]: 'npm:is-number@6.0.0',
    },
  })
  const installArgs = [
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    `--lockfile-version=${lockVersion}`,
  ]
  const lock = call(root, 'npm', ['install', '--package-lock-only', ...installArgs])
  expect(lock.status, lock.output).toBe(0)
  const install = call(root, 'npm', [
    'ci',
    ...installArgs,
    ...(omitOptional ? ['--omit=optional'] : []),
  ])
  expect(install.status, install.output).toBe(0)
  return { root, nested }
}

beforeAll(() => {
  mkdirSync(join(upstream, 'skills', skill), { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: upstream, encoding: 'utf8' }).trim()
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

it.each([2, 3])(
  'checks and syncs root, hoisted and nested npm dependencies with lockfile v%s',
  lockVersion => {
    const { root, nested } = workspaceConsumer(
      `npm v${lockVersion} workspace consumer`,
      lockVersion,
    )
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
    expect(lock.lockfileVersion).toBe(lockVersion)
    expect(lock.packages[`node_modules/${dependency}`].version).toBe('7.0.0')
    expect(lock.packages[`packages/two/node_modules/${dependency}`].version).toBe('6.0.0')
    expect(
      JSON.parse(readFileSync(join(nested, 'node_modules', dependency, 'package.json'), 'utf8'))
        .version,
    ).toBe('6.0.0')

    const vendored = join(root, '.agents/skills', skill, 'SKILL.md')
    const sharedLock = join(root, 'skills-lock.json')
    configure(root, ['.', '@example/hoisted', 'packages/one'])
    for (const version of versions) {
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

      const after = snapshot(root)
      const recheck = cli(root, 'check')
      expect(recheck.status, recheck.output).toBe(0)
      expect(snapshot(root)).toEqual(after)
    }
  },
  fixtureTimeout(120_000),
)

it.each([2, 3])(
  'syncs the exact Git commit from npm lockfile v%s after the upstream branch moves',
  lockVersion => {
    const root = join(temporary, `npm Git consumer v${lockVersion}`)
    const gitUpstream = join(temporary, `npm Git upstream v${lockVersion}`)
    const gitSource = 'https://git.example.test/Team/Math.git'
    const gitDependency = 'fixture-git-math'
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: gitUpstream, encoding: 'utf8' }).trim()
    mkdirSync(root)
    mkdirSync(join(gitUpstream, 'skills', skill), { recursive: true })
    git('init', '-q', '-b', 'fixture')
    const commitSkill = (body: string) => {
      writeFileSync(join(gitUpstream, 'skills', skill, 'SKILL.md'), body)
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
        body,
      )
      return git('rev-parse', 'HEAD')
    }
    writeJson(join(gitUpstream, 'package.json'), {
      name: gitDependency,
      version: '1.0.0',
      files: ['index.js'],
    })
    writeFileSync(join(gitUpstream, 'index.js'), 'export default 1\n')
    const pin = commitSkill(document('1.0.0'))
    writeJson(join(root, 'package.json'), {
      name: 'git-consumer',
      dependencies: { [gitDependency]: `git+${gitSource}#fixture` },
    })
    const gitEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(gitUpstream).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: gitSource,
    }
    const installArgs = [
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `--lockfile-version=${lockVersion}`,
    ]
    const lock = call(root, 'npm', ['install', '--package-lock-only', ...installArgs], gitEnv)
    expect(lock.status, lock.output).toBe(0)
    const install = call(root, 'npm', ['ci', ...installArgs], gitEnv)
    expect(install.status, install.output).toBe(0)
    const lockPath = join(root, 'package-lock.json')
    const original = readFileSync(lockPath, 'utf8')
    expect(JSON.parse(original).packages[`node_modules/${gitDependency}`].resolved).toBe(
      `git+${gitSource}#${pin}`,
    )
    configure(root, ['.'], { dependency: gitDependency, name: skill })
    const laterPin = commitSkill(document('same version, later commit'))

    const gitCli = (...args: string[]) => runPackedCli(root, args, { ...env, ...gitEnv })
    const before = snapshot(root)
    const drift = gitCli('check')
    expect(drift.status, drift.output).toBe(1)
    expect(drift.output).toContain(pin)
    expect(snapshot(root)).toEqual(before)

    const sync = gitCli('sync')
    expect(sync.status, sync.output).toBe(0)
    expect(
      readFileSync(join(root, '.agents/skills', skill, 'SKILL.md'), 'utf8').replaceAll(
        '\r\n',
        '\n',
      ),
    ).toBe(document('1.0.0'))
    expect(
      JSON.parse(readFileSync(join(root, 'skills-lock.json'), 'utf8')).skills[skill],
    ).toMatchObject({
      source: gitSource,
      ref: pin,
      commit: pin,
    })
    const versionless = JSON.parse(original)
    delete versionless.packages[`node_modules/${gitDependency}`].version
    writeJson(lockPath, versionless)
    const clean = gitCli('check')
    expect(clean.status, clean.output).toBe(0)

    writeFileSync(lockPath, original.replaceAll(pin, pin.slice(0, 7)))
    const shortened = gitCli('check')
    expect(shortened.status, shortened.output).toBe(2)
    expect(shortened.output).toContain('Regenerate the npm lockfile with a full Git commit pin.')

    writeFileSync(lockPath, original.replaceAll(pin, laterPin))
    const stale = gitCli('check')
    expect(stale.status, stale.output).toBe(2)
    expect(stale.output).toContain(`does not match locked Git commit ${laterPin}`)
  },
  fixtureTimeout(120_000),
)

it(
  'reports locked workspace conflicts before checking the physical install',
  () => {
    const { root, nested } = workspaceConsumer('npm conflicting versions consumer', 3)
    const nestedPackage = join(nested, 'node_modules', dependency)
    rmSync(nestedPackage, { recursive: true })
    configure(root, ['.', '@example/nested'])
    const conflict = cli(root, 'check')
    expect(conflict.status, conflict.output).toBe(2)
    expect(conflict.output).toContain(
      `Conflicting versions of ${dependency}: fixture-root at 7.0.0, @example/nested at 6.0.0`,
    )

    configure(root, ['@example/nested'])
    const missing = cli(root, 'check')
    expect(missing.status, missing.output).toBe(2)
    expect(missing.output).toContain(`Missing installed dependency ${dependency}@6.0.0`)
    expect(missing.output).toContain('Reinstall dependencies from the lockfile.')
  },
  fixtureTimeout(30_000),
)

it(
  'checks bundled skills in the installed package selected by the npm lock',
  () => {
    const { root, nested } = workspaceConsumer('npm installed package consumer', 3)
    const rootPackage = join(root, 'node_modules', dependency)
    const nestedPackage = join(nested, 'node_modules', dependency)
    configure(root, ['packages/two'])

    writeFileSync(join(rootPackage, 'SKILL.md'), document('7.0.0'))
    writeFileSync(
      join(nestedPackage, 'SKILL.md'),
      document('6.0.0').replace(skill, 'another-guide'),
    )
    const sync = cli(root, 'sync')
    expect(sync.status, sync.output).toBe(0)

    writeFileSync(join(nestedPackage, 'SKILL.md'), document('6.0.0'))
    const before = snapshot(root)
    const bundled = cli(root, 'sync')
    expect(bundled.status, bundled.output).toBe(2)
    expect(bundled.output).toContain(
      `${dependency}@6.0.0 in @example/nested already ships ${skill}`,
    )
    expect(bundled.output).toContain('npx skills sync')
    expect(snapshot(root)).toEqual(before)

    const manifestPath = join(nestedPackage, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    writeJson(manifestPath, { ...manifest, version: '7.0.0' })
    const mismatch = cli(root, 'check')
    expect(mismatch.status, mismatch.output).toBe(2)
    expect(mismatch.output).toContain('is is-number@7.0.0; expected is-number@6.0.0')
    expect(mismatch.output).toContain('Reinstall dependencies from the lockfile.')
  },
  fixtureTimeout(30_000),
)

it(
  'prefers npm shrinkwrap and follows manager selection precedence',
  () => {
    const { root } = workspaceConsumer('npm shrinkwrap consumer', 3)
    configure(root, ['.'])
    const shrinkwrap = call(root, 'npm', ['shrinkwrap'])
    expect(shrinkwrap.status, shrinkwrap.output).toBe(0)

    const packageLock = join(root, 'package-lock.json')
    writeJson(packageLock, { lockfileVersion: 1, dependencies: {} })
    rmSync(join(root, 'node_modules', '.package-lock.json'))
    const before = snapshot(root)
    const detected = cli(root, 'check')
    expect(detected.status, detected.output).toBe(1)
    expect(detected.output).toContain('v7.0.0')
    expect(snapshot(root)).toEqual(before)

    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 1\n')
    const ambiguous = cli(root, 'check')
    expect(ambiguous.status, ambiguous.output).toBe(2)
    expect(ambiguous.output).toContain('Ambiguous package manager lockfiles')

    const packagePath = join(root, 'package.json')
    const manifest = JSON.parse(readFileSync(packagePath, 'utf8'))
    writeJson(packagePath, { ...manifest, packageManager: 'npm@10.9.3' })
    const declared = cli(root, 'check')
    expect(declared.status, declared.output).toBe(1)
    const overridden = cli(root, 'check', '--package-manager', 'pnpm')
    expect(overridden.status, overridden.output).toBe(2)
    expect(overridden.output).toContain('Unsupported pnpm lockfile format')

    rmSync(join(root, 'npm-shrinkwrap.json'))
    const unsupported = cli(root, 'check')
    expect(unsupported.status, unsupported.output).toBe(2)
    expect(unsupported.output).toContain(
      'Unsupported npm lockfile format. Expected lockfileVersion 2 or 3 with a packages object.',
    )
  },
  fixtureTimeout(30_000),
)

it(
  'reports a locked optional dependency omitted from the npm install',
  () => {
    const { root } = workspaceConsumer('npm omitted optional consumer', 3, true)
    configure(root, ['packages/two'])
    const before = snapshot(root)
    const omitted = cli(root, 'check')
    expect(omitted.status, omitted.output).toBe(1)
    expect(omitted.output).toContain(
      `Optional dependency ${dependency}@6.0.0 is omitted in @example/nested.`,
    )
    expect(snapshot(root)).toEqual(before)
  },
  fixtureTimeout(30_000),
)
