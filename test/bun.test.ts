import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import spawn from 'cross-spawn'
import { afterAll, beforeAll, expect, it } from 'vitest'

const repository = fileURLToPath(new URL('../', import.meta.url))
const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-bun-test-'))
const upstream = join(temporary, 'upstream')
const source = 'example/math'
const dependency = '@example/math'
const skill = 'math-guide'
const versions = ['6.0.0', '7.0.0']
const commits = new Map<string, string>()
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: `https://github.com/${source}.git`,
  BUN_INSTALL_CACHE_DIR: join(temporary, 'bun-cache'),
  npm_config_cache: join(temporary, 'npm-cache'),
}
let tarball: string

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
  const { status, stdout, stderr, error } = spawn.sync(bin, args, { cwd, env, encoding: 'utf8' })
  if (error) throw error
  return { status, output: stdout + stderr, stdout }
}

function cli(root: string, ...args: string[]) {
  return call(root, 'npx', ['--yes', '--prefer-offline', '--package', tarball, '--', 'dependencies-skills', ...args])
}

function configure(root: string, projects: string[]) {
  writeJson(join(root, 'dependencies-skills.json'), { projects, mappings: [{ dependency, name: skill, source }] })
}

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = join(entry.parentPath, entry.name)
      const content = entry.isSymbolicLink() ? readlinkSync(file) : entry.isFile() ? readFileSync(file).toString('base64') : null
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
  const pack = call(repository, 'npm', ['pack', '--json', '--pack-destination', temporary])
  expect(pack.status, pack.output).toBe(0)
  tarball = join(temporary, JSON.parse(pack.stdout)[0].filename)

  mkdirSync(join(upstream, 'skills', skill), { recursive: true })
  git('init', '-q')
  for (const version of versions) {
    writeFileSync(join(upstream, 'skills', skill, 'SKILL.md'), document(version))
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', `Add ${version} skill`)
    commits.set(version, git('rev-parse', 'HEAD'))
    git('tag', `v${version}`)
  }
}, 30_000)

afterAll(() => rmSync(temporary, { recursive: true, force: true }))

it.each(['hoisted', 'isolated'])('checks and syncs Bun workspace skills with the %s linker', (linker) => {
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
}, 120_000)

it('reports an omitted nested optional dependency when a different root version is installed', () => {
  const { root, nested } = consumer('Bun omitted optional consumer')
  configure(root, ['@example/nested'])
  rmSync(join(nested, 'node_modules', dependency), { recursive: true })

  const omitted = cli(root, 'check')
  expect(omitted.status, omitted.output).toBe(1)
  expect(omitted.output).toContain(`Optional dependency ${dependency}@6.0.0 is omitted`)
}, 30_000)

it('reports conflicting versions before inspecting installed dependencies', () => {
  const { root, nested } = consumer('Bun conflicting consumer')
  configure(root, ['.', '@example/nested'])
  rmSync(join(nested, 'node_modules', dependency), { recursive: true })

  const conflict = cli(root, 'check')
  expect(conflict.status, conflict.output).toBe(2)
  expect(conflict.output).toContain(`Conflicting versions of ${dependency}: fixture-root at 7.0.0, @example/nested at 6.0.0`)
}, 30_000)

it('applies bundled-skill detection to the matching installed Bun package', () => {
  const { root, nested } = consumer('Bun bundled consumer')
  configure(root, ['packages/two'])
  const rootPackage = join(root, 'node_modules', dependency)
  const nestedPackage = join(nested, 'node_modules', dependency)
  writeFileSync(join(rootPackage, 'SKILL.md'), document('7.0.0'))
  writeFileSync(join(nestedPackage, 'SKILL.md'), document('6.0.0').replace(skill, 'another-guide'))

  const drift = cli(root, 'check')
  expect(drift.status, drift.output).toBe(1)
  writeFileSync(join(nestedPackage, 'SKILL.md'), document('6.0.0'))

  const bundled = cli(root, 'sync')
  expect(bundled.status, bundled.output).toBe(2)
  expect(bundled.output).toContain(`${dependency}@6.0.0 in @example/nested already ships ${skill}`)
  expect(bundled.output).toContain('npx skills sync')
}, 30_000)

it('reports unsupported Bun lockfile formats', () => {
  const root = join(temporary, 'Bun unsupported lockfile consumer')
  mkdirSync(root)
  writeJson(join(root, 'package.json'), { dependencies: { [dependency]: 'npm:is-number@7.0.0' } })
  configure(root, ['.'])
  writeFileSync(join(root, 'bun.lockb'), Buffer.from([0, 1, 2]))

  const binary = cli(root, 'check')
  expect(binary.status, binary.output).toBe(2)
  expect(binary.output).toContain('Unsupported Bun lockfile format: bun.lockb')

  writeFileSync(join(root, 'bun.lock'), '{ "lockfileVersion": 99, "workspaces": {}, "packages": {} }')

  const unsupported = cli(root, 'check')
  expect(unsupported.status, unsupported.output).toBe(2)
  expect(unsupported.output).toContain('Unsupported Bun lockfile format. Expected bun.lock version')
}, 30_000)
