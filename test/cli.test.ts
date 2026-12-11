import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { list } from 'tar'
import { afterAll, beforeAll, expect, inject, it } from 'vitest'
import { fixtureTimeout } from './fixture-timeout.js'
import { runFixtureCommand, runPackedCli } from './packed-cli.js'

const repository = fileURLToPath(new URL('../', import.meta.url))
const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-test-'))
const upstream = join(temporary, 'upstream')
const cli = join(repository, 'dist/index.js')
const node = process.execPath
const sourceOnly = process.env.DEPENDENCIES_SKILLS_TEST_SOURCE_ONLY === '1'
const configName = 'dependencies-skills.json'
const source = 'example/ui'
const genericSource = 'https://git.example.test:8443/Team/Example'
const gitUpstream = join(temporary, 'Git upstream')
const githubUpstream = join(temporary, 'GitHub upstream')
const skillDocument = '---\nname: ui-guide\ndescription: Example UI guide\n---\n\nRead me.\n'
const eveSkillDocument = skillDocument.replace('---\n\nRead me.', 'allowed-tools: Bash\n---\n\nRead me.')
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '4',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: `https://github.com/${source}.git`,
  GIT_CONFIG_KEY_1: `url.${pathToFileURL(gitUpstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_1: genericSource,
  GIT_CONFIG_KEY_2: `url.${pathToFileURL(githubUpstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_2: 'https://github.com/example/git-kit.git',
  GIT_CONFIG_KEY_3: `url.${pathToFileURL(githubUpstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_3: 'ssh://git@github.com/EXAMPLE/GIT-KIT.git',
  npm_config_cache: join(temporary, 'npm-cache'),
}
let commit: string

function gitIn(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function git(...args: string[]) {
  return gitIn(upstream, ...args)
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function command(cwd: string, args: string[]) {
  if (!sourceOnly) return runPackedCli(cwd, args, env)
  const { status, stdout, stderr, error } = spawnSync(node, [cli, ...args], { cwd, env, encoding: 'utf8' })
  if (error) throw error
  return { status, output: stdout + stderr }
}

function call(cwd: string, bin: string, args: string[]) {
  return runFixtureCommand(cwd, bin, args, env)
}

function manualConsumer(name: string) {
  const root = join(temporary, name)
  const installed = join(root, 'node_modules/example-ui')
  mkdirSync(installed, { recursive: true })
  writeJson(join(installed, 'package.json'), { name: 'example-ui', version: '1.0.0' })
  writeJson(join(root, 'package.json'), { name: 'consumer', dependencies: { 'example-ui': '^1.0.0' } })
  writeFileSync(join(root, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      example-ui:
        specifier: ^1.0.0
        version: 1.0.0
packages:
  example-ui@1.0.0:
    resolution: {integrity: sha512-test}
snapshots:
  example-ui@1.0.0: {}
`)
  writeJson(join(root, configName), { projects: ['.'], mappings: [{ dependency: 'example-ui', name: 'ui-guide', source }] })
  return { root, installed }
}

beforeAll(() => {
  if (sourceOnly) execFileSync(node, [join(repository, 'node_modules/typescript/bin/tsc'), '-p', repository])
  mkdirSync(join(upstream, 'skills/ui-guide'), { recursive: true })
  git('init', '-q')
  writeFileSync(join(upstream, 'skills/ui-guide/SKILL.md'), skillDocument)
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add skill')
  commit = git('rev-parse', 'HEAD')
  git('tag', 'v1.0.0')
  git('tag', '7.0.0')
  git('tag', 'release/1.0.0')
  writeFileSync(join(upstream, 'skills/ui-guide/SKILL.md'), eveSkillDocument)
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add allowed tools')
  git('tag', 'with-tools/1.0.0')
})
afterAll(() => rmSync(temporary, { recursive: true, force: true }))

it('reports read-only drift for the root registry dependency', () => {
  const { root } = manualConsumer('root-check')
  const lock = join(root, 'skills-lock.json')
  const original = '{"version":1,"skills":{}}\n'
  writeFileSync(lock, original)

  const drift = command(root, ['check'])
  expect(drift.output).toMatch(/ui-guide.*out of sync/)
  expect(drift.status).toBe(1)
  expect(existsSync(join(root, '.agents'))).toBe(false)
  expect(readFileSync(lock, 'utf8')).toBe(original)
})

it('preserves canonical skill content and provenance when staging for Eve', () => {
  const { root } = manualConsumer('eve-agent')
  writeJson(join(root, configName), {
    projects: ['.'],
    mappings: [{ dependency: 'example-ui', name: 'ui-guide', source, gitTag: 'with-tools/{version}' }],
    agent: 'eve',
  })

  const sync = command(root, ['sync'])
  expect(sync.status, sync.output).toBe(0)
  const vendored = join(root, '.agents/skills/ui-guide/SKILL.md')
  expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(eveSkillDocument)
  expect(existsSync(join(root, 'agent'))).toBe(false)
  const lock = join(root, 'skills-lock.json')
  const original = readFileSync(lock, 'utf8')
  expect(JSON.parse(original).skills['ui-guide']).toMatchObject({
    source,
    ref: 'with-tools/1.0.0',
    commit: git('rev-parse', 'with-tools/1.0.0'),
  })
  const check = command(root, ['check'])
  expect(check.status, check.output).toBe(0)
  expect(readFileSync(lock, 'utf8')).toBe(original)
})

it.each([
  ['agnt', { agnt: 'eve' }, {}],
  ['gtiTag', {}, { gtiTag: 'release/{version}' }],
])('rejects unknown configuration key %s', (key, config, mapping) => {
  const { root } = manualConsumer(`invalid-${key}`)
  writeJson(join(root, configName), {
    projects: ['.'],
    mappings: [{ dependency: 'example-ui', name: 'ui-guide', source, ...mapping }],
    ...config,
  })

  const check = command(root, ['check'])
  expect(check.status, check.output).toBe(2)
  expect(check.output).toContain(`Unrecognized key: "${key}"`)
})

it.each(['npm', 'Yarn Classic'])('rejects direct HTTP tarball declarations in %s', (manager) => {
  const { root } = manualConsumer(`tarball-${manager}`)
  const url = 'https://downloads.example.test/example-ui-1.0.0.tgz'
  const dependencies = { 'example-ui': url }
  writeJson(join(root, 'package.json'), {
    name: 'consumer',
    packageManager: manager === 'npm' ? 'npm@10.9.3' : 'yarn@1.22.22',
    dependencies,
  })
  if (manager === 'npm') {
    writeJson(join(root, 'package-lock.json'), {
      lockfileVersion: 3,
      packages: {
        '': { dependencies },
        'node_modules/example-ui': { version: '1.0.0', resolved: url },
      },
    })
  } else {
    writeFileSync(join(root, 'yarn.lock'), `# yarn lockfile v1
"example-ui@${url}":
  version "1.0.0"
  resolved "${url}#4789d8f6a582891e1216b57ad3b875b21ab2716a"
`)
  }

  const sync = command(root, ['sync'])
  expect(sync.status, sync.output).toBe(2)
  expect(sync.output).toContain(`Unsupported direct HTTP tarball for example-ui in consumer (${manager})`)
  expect(existsSync(join(root, 'skills-lock.json'))).toBe(false)
  expect(existsSync(join(root, '.agents'))).toBe(false)
})

it.skipIf(sourceOnly)('runs help, version, check, sync, and recheck from the packed CLI via npx', () => {
  const tarball = inject('tarball')
  const archive = new Map<string, Buffer[]>()
  list({
    file: tarball,
    sync: true,
    strict: true,
    onReadEntry(entry) {
      expect(entry.type).toBe('File')
      expect(archive.has(entry.path)).toBe(false)
      const chunks: Buffer[] = []
      archive.set(entry.path, chunks)
      if (['package/package.json', 'package/dist/index.js', 'package/LICENSE'].includes(entry.path)) {
        entry.on('data', (chunk) => chunks.push(chunk))
      }
    },
  })
  expect([...archive.keys()]).toEqual(expect.arrayContaining([
    'package/dist/index.js', 'package/dist/config.js', 'package/dist/installed.js',
    'package/dist/pnpm.js', 'package/dist/project.js',
    'package/package.json', 'package/README.md', 'package/LICENSE',
  ]))
  expect([...archive.keys()].every((path) => /^package\/(dist\/[a-z0-9-]+\.js|package\.json|README\.md|LICENSE|NOTICE(?:\.md)?)$/.test(path))).toBe(true)
  const contents = (path: string) => Buffer.concat(archive.get(path) ?? []).toString('utf8')
  expect(contents('package/dist/index.js')).toMatch(/^#!\/usr\/bin\/env node\r?\n/)
  expect(contents('package/LICENSE')).toMatch(/^MIT License/)
  const manifest = JSON.parse(contents('package/package.json'))
  const expectedVersion = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')).version
  expect(manifest).toMatchObject({
    name: 'dependencies-skills',
    version: expectedVersion,
    license: 'MIT',
    bin: { 'dependencies-skills': './dist/index.js' },
  })

  const root = join(temporary, 'packed consumer')
  const managerLock = join(root, 'pnpm-lock.yaml')
  const sharedLock = join(root, 'skills-lock.json')
  const otherSkill = join(root, '.agents/skills/independent')
  const vendored = join(root, '.agents/skills/ui-guide/SKILL.md')
  const unrelated = { source: 'other/skill', sourceType: 'github', ref: 'v1', computedHash: 'unrelated-entry' }
  mkdirSync(otherSkill, { recursive: true })
  writeFileSync(join(otherSkill, 'SKILL.md'), 'Independent skill')
  writeJson(sharedLock, { version: 2, skills: { independent: unrelated } })
  writeJson(join(root, 'package.json'), {
    name: 'fixture-consumer',
    packageManager: 'pnpm@10.34.9',
    dependencies: { 'is-number': '7.0.0' },
  })
  writeJson(join(root, configName), { projects: ['.'], mappings: [{ dependency: 'is-number', name: 'ui-guide', source }] })
  const installArgs = ['install', '--ignore-scripts', '--store-dir', join(temporary, 'pnpm-store')]
  const lock = call(root, 'pnpm', [...installArgs, '--lockfile-only'])
  expect(lock.status, lock.output).toBe(0)
  const install = call(root, 'pnpm', [...installArgs, '--frozen-lockfile'])
  expect(install.status, install.output).toBe(0)

  const npx = (...args: string[]) => runPackedCli(root, args, env)
  const help = npx('--help')
  const checkHelp = npx('check', '-h')
  const version = npx('--version')
  expect(help.status, help.output).toBe(0)
  expect(help.stdout).toContain('check|sync')
  expect(checkHelp.status, checkHelp.output).toBe(0)
  expect(checkHelp.stdout).toContain('dependencies-skills check')
  expect(checkHelp.stdout).toContain('--config')
  expect(checkHelp.stdout).toContain('--package-manager')
  expect(version.status, version.output).toBe(0)
  expect(version.stdout.trim()).toBe(expectedVersion)

  const lockContents = readFileSync(managerLock, 'utf8')
  const originalSharedLock = readFileSync(sharedLock, 'utf8')
  const drift = npx('check')
  expect(drift.status, drift.output).toBe(1)
  expect(drift.output).toMatch(/ui-guide.*out of sync/)
  expect(readFileSync(managerLock, 'utf8')).toBe(lockContents)
  expect(readFileSync(sharedLock, 'utf8')).toBe(originalSharedLock)
  expect(existsSync(vendored)).toBe(false)

  const synced = npx('sync')
  expect(synced.status, synced.output).toBe(0)
  expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(skillDocument)
  const afterSync = readFileSync(sharedLock, 'utf8')
  expect(JSON.parse(afterSync).skills).toMatchObject({
    independent: unrelated,
    'ui-guide': { source, ref: '7.0.0', commit, computedHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
  })
  expect(readFileSync(join(otherSkill, 'SKILL.md'), 'utf8')).toBe('Independent skill')
  const recheck = npx('check')
  expect(recheck.status, recheck.output).toBe(0)
  expect(readFileSync(sharedLock, 'utf8')).toBe(afterSync)
  expect(readFileSync(managerLock, 'utf8')).toBe(lockContents)

  const invalidConfig = 'invalid-config.json'
  writeJson(join(root, invalidConfig), {
    projects: ['.'],
    mappings: [
      { dependency: 'is-number', name: 'ui-guide', source: 'not a Git repository' },
      { dependency: 'is-number', name: 'other-guide', source, gitTag: 'release' },
    ],
  })
  const invalid = npx('check', '--config', invalidConfig)
  expect(invalid.status, invalid.output).toBe(2)
  expect(invalid.output).toContain('mappings[0].source')
  expect(invalid.output).toContain('Git URL or GitHub owner/repo')
  expect(invalid.output).toContain('mappings[1].gitTag')
  expect(invalid.output).toContain('pattern containing {version}')

  const packagePath = join(root, 'node_modules/is-number')
  expect(lstatSync(packagePath).isSymbolicLink()).toBe(true)
  const linkedSkill = join(temporary, 'linked skill')
  mkdirSync(linkedSkill)
  mkdirSync(join(packagePath, 'skills'))
  symlinkSync(linkedSkill, join(packagePath, 'skills', 'unrelated-directory-name'), 'junction')
  writeFileSync(join(linkedSkill, 'SKILL.md'), skillDocument.replace('ui-guide', 'UI Guide'))
  const bundled = npx('sync')
  expect(bundled.status, bundled.output).toBe(2)
  expect(bundled.output).toContain('npx skills sync')
  expect(bundled.output).toContain('skills/unrelated-directory-name/SKILL.md')
  expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(skillDocument)
  expect(readFileSync(sharedLock, 'utf8')).toBe(afterSync)

  writeFileSync(join(packagePath, 'SKILL.md'), skillDocument.replace('ui-guide', 'different-guide'))
  const different = npx('check')
  expect(different.status, different.output).toBe(0)

  writeJson(join(root, configName), {
    projects: ['.'],
    mappings: [
      { dependency: 'is-number', name: 'ui-guide', source },
      { dependency: 'is-number', name: 'absent-skill', source },
    ],
  })
  writeFileSync(vendored, 'Locally modified')
  const failed = npx('sync')
  expect(failed.status, failed.output).toBe(2)
  expect(failed.output).toContain('absent-skill')
  expect(readFileSync(vendored, 'utf8')).toBe('Locally modified')
  expect(readFileSync(sharedLock, 'utf8')).toBe(afterSync)
  expect(readFileSync(join(otherSkill, 'SKILL.md'), 'utf8')).toBe('Independent skill')
}, fixtureTimeout(120_000))

it('preserves an existing version 1 lock and unrelated entries when syncing', () => {
  const { root } = manualConsumer('legacy-lock')
  const lock = join(root, 'skills-lock.json')
  const unrelated = { source: 'other/skill', sourceType: 'github', ref: 'v1', computedHash: 'a'.repeat(64) }
  writeJson(lock, { version: 1, skills: { independent: unrelated } })

  const sync = command(root, ['sync'])
  expect(sync.status, sync.output).toBe(0)
  expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({
    version: 1,
    skills: {
      independent: unrelated,
      'ui-guide': { source, ref: 'v1.0.0', commit, computedHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    },
  })
  const recheck = command(root, ['check'])
  expect(recheck.status, recheck.output).toBe(0)
}, fixtureTimeout(30_000))

it('uses the project document after a pnpm bootstrap lockfile document', () => {
  const { root } = manualConsumer('bootstrap-lock')
  const lockPath = join(root, 'pnpm-lock.yaml')
  const projectDocument = readFileSync(lockPath, 'utf8')
  writeFileSync(lockPath, `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm: { specifier: 12.25.1, version: 12.25.1 }
---
${projectDocument}`)
  const result = command(root, ['check'])
  expect(result.status, result.output).toBe(1)
})

it('resolves exact names and paths once and accepts explicit config paths', () => {
  const { root } = manualConsumer('selectors')
  const workspace = join(root, 'packages/kit')
  const lockPath = join(root, 'pnpm-lock.yaml')
  mkdirSync(workspace, { recursive: true })
  writeJson(join(workspace, 'package.json'), { name: '@example/kit', devDependencies: { 'example-ui': '^1.0.0' } })
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  writeFileSync(lockPath, readFileSync(lockPath, 'utf8').replace('packages:\n', `  packages/kit:
    devDependencies:
      example-ui:
        specifier: ^1.0.0
        version: 1.0.0
packages:
`))
  const config = {
    projects: ['.', '@example/kit', 'packages/kit'],
    mappings: [{ dependency: 'example-ui', name: 'ui-guide', source, gitTag: 'release/{version}' }],
  }
  writeJson(join(root, 'alternate.json'), config)
  const relative = command(root, ['--config', './alternate.json', 'check'])
  expect(relative.status, relative.output).toBe(1)
  expect(relative.output).toContain('release/1.0.0')

  const absolute = command(root, ['check', `--config=${join(root, 'alternate.json')}`])
  expect(absolute.status, absolute.output).toBe(1)
  writeJson(join(root, 'alternate.json'), { ...config, projects: ['packages/*'] })
  const wildcard = command(root, ['check', '--config', 'alternate.json'])
  expect(wildcard.status, wildcard.output).toBe(2)
  expect(wildcard.output).toContain('No project matches selector "packages/*"')
})

it.each([
  { args: ['check', '--unknown'], message: 'Unknown option' },
  { args: ['check', '--config'], message: 'argument missing' },
  { args: ['check', '--config', 'first.json', '--config=second.json'], message: 'Each option may be supplied once' },
  { args: ['check', 'sync'], message: 'Expected check or sync' },
])('rejects invalid arguments $args with the usage exit code', ({ args, message }) => {
  const result = command(temporary, args)
  expect(result.status, result.output).toBe(2)
  expect(result.output).toContain(message)
})

it('rejects conflicting locked versions and distinguishes missing from omitted installs', () => {
  const { root, installed } = manualConsumer('install-errors')
  const lockPath = join(root, 'pnpm-lock.yaml')
  const originalLock = readFileSync(lockPath, 'utf8')
  rmSync(installed, { recursive: true })
  const missing = command(root, ['check'])
  expect(missing.status, missing.output).toBe(2)
  expect(missing.output).toContain('Reinstall dependencies from the lockfile')

  writeJson(join(root, 'package.json'), { name: 'consumer', optionalDependencies: { 'example-ui': '^1.0.0' } })
  writeFileSync(lockPath, originalLock.replace('    dependencies:', '    optionalDependencies:'))
  const omitted = command(root, ['check'])
  expect(omitted.status, omitted.output).toBe(1)
  expect(omitted.output).toContain('Optional dependency example-ui@1.0.0 is omitted')

  mkdirSync(installed)
  writeJson(join(installed, 'package.json'), { name: 'example-ui', version: '2.0.0' })
  const stale = command(root, ['check'])
  expect(stale.status, stale.output).toBe(2)
  expect(stale.output).toContain('expected example-ui@1.0.0. Reinstall')

  mkdirSync(join(root, 'other'))
  writeJson(join(root, 'other/package.json'), { name: 'other', dependencies: { 'example-ui': '^2.0.0' } })
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: [other]\n')
  writeJson(join(root, configName), {
    projects: ['.', 'other'],
    mappings: [{ dependency: 'example-ui', name: 'ui-guide', source }],
  })
  writeFileSync(lockPath, `lockfileVersion: '9.0'
importers:
  .:
    optionalDependencies:
      example-ui: {specifier: ^1.0.0, version: 1.0.0}
  other:
    dependencies:
      example-ui: {specifier: ^2.0.0, version: 2.0.0}
packages:
  example-ui@1.0.0:
    resolution: {integrity: sha512-test}
  example-ui@2.0.0:
    resolution: {integrity: sha512-test}
`)
  const conflict = command(root, ['check'])
  expect(conflict.status, conflict.output).toBe(2)
  expect(conflict.output).toContain('Conflicting versions of example-ui: consumer at 1.0.0, other at 2.0.0')
})

it('selects the manager by override, declaration, then available lockfiles', () => {
  const { root } = manualConsumer('manager-choice')
  writeJson(join(root, 'package-lock.json'), {})
  const ambiguous = command(root, ['check'])
  expect(ambiguous.status, ambiguous.output).toBe(2)
  expect(ambiguous.output).toContain('Ambiguous package manager lockfiles')

  const manifest = { name: 'consumer', dependencies: { 'example-ui': '^1.0.0' } }
  writeJson(join(root, 'package.json'), { ...manifest, packageManager: 'pnpm@10.34.9' })
  const declared = command(root, ['check'])
  expect(declared.status, declared.output).toBe(1)

  writeJson(join(root, 'package.json'), { ...manifest, packageManager: 'yarn@4.0.0' })
  const unavailable = command(root, ['check'])
  expect(unavailable.status, unavailable.output).toBe(2)
  expect(unavailable.output).toContain('yarn lockfile is unavailable')
  const override = command(root, ['check', '--package-manager', 'pnpm'])
  expect(override.status, override.output).toBe(1)

  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: \'6.0\'\nimporters: {}\n')
  const unsupported = command(root, ['check', '--package-manager', 'pnpm'])
  expect(unsupported.status, unsupported.output).toBe(2)
  expect(unsupported.output).toContain('Unsupported pnpm lockfile format')
})

it('rejects duplicate mappings and unverified tags with the error exit code', () => {
  const { root } = manualConsumer('mapping-errors')
  const configFile = join(root, configName)
  const mapping = { dependency: 'example-ui', name: 'ui-guide', source }
  writeJson(configFile, { projects: ['.'], mappings: [mapping, mapping] })
  const duplicate = command(root, ['check'])
  expect(duplicate.status, duplicate.output).toBe(2)
  expect(duplicate.output).toContain('Duplicate skill mapping for ui-guide')

  writeJson(configFile, { projects: ['.'], mappings: [{ ...mapping, gitTag: 'absent/{version}' }] })
  const unverified = command(root, ['check'])
  expect(unverified.status, unverified.output).toBe(2)
  expect(unverified.output).toContain('No matching Git tag')
})

it('resolves registry aliases using the locked package identity and direct overrides', () => {
  const { root, installed } = manualConsumer('registry-alias')
  writeJson(join(root, 'package.json'), {
    name: 'consumer',
    dependencies: { 'example-ui': '^1.0.0' },
    pnpm: { overrides: { 'example-ui': 'npm:example-real@1.0.0' } },
  })
  writeJson(join(installed, 'package.json'), { name: 'example-real', version: '1.0.0' })
  writeFileSync(join(root, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'
overrides:
  example-ui: npm:example-real@1.0.0
importers:
  .:
    dependencies:
      example-ui:
        specifier: npm:example-real@1.0.0
        version: example-real@1.0.0
packages:
  example-real@1.0.0:
    resolution: {integrity: sha512-test}
`)
  const result = command(root, ['check'])
  expect(result.status, result.output).toBe(1)
})

it.skipIf(sourceOnly)('vendors the exact generic Git commit through the packed CLI after the dependency tag moves', () => {
  const skill = join(gitUpstream, 'skills/ui-guide/SKILL.md')
  mkdirSync(join(skill, '..'), { recursive: true })
  gitIn(gitUpstream, 'init', '-q')
  writeJson(join(gitUpstream, 'package.json'), { name: 'example-kit', version: '1.0.0', files: [] })
  writeFileSync(skill, skillDocument)
  gitIn(gitUpstream, 'add', '.')
  const commitArgs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm']
  gitIn(gitUpstream, ...commitArgs, 'Add first skill')
  const pinned = gitIn(gitUpstream, 'rev-parse', 'HEAD')
  gitIn(gitUpstream, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'tag.gpgsign=false',
    'tag', '-a', 'release/1.0.0', '-m', 'Initial release')
  gitIn(gitUpstream, 'tag', 'moving')

  const root = join(temporary, 'packed Git consumer')
  mkdirSync(root)
  writeJson(join(root, 'package.json'), {
    name: 'git-consumer',
    packageManager: 'pnpm@10.34.9',
    dependencies: { 'kit-alias': `git+${genericSource}#moving` },
  })
  const installArgs = ['install', '--ignore-scripts', '--store-dir', join(temporary, 'pnpm-store')]
  const lock = call(root, 'pnpm', [...installArgs, '--lockfile-only'])
  expect(lock.status, lock.output).toBe(0)
  const install = call(root, 'pnpm', [...installArgs, '--frozen-lockfile'])
  expect(install.status, install.output).toBe(0)

  writeFileSync(skill, skillDocument.replace('Read me.', 'New content at the same package version.'))
  gitIn(gitUpstream, 'add', '.')
  gitIn(gitUpstream, ...commitArgs, 'Change skill')
  const later = gitIn(gitUpstream, 'rev-parse', 'HEAD')
  gitIn(gitUpstream, 'tag', '-f', 'moving')
  gitIn(gitUpstream, 'tag', 'v1.0.0')

  const npx = (...args: string[]) => runPackedCli(root, args, env)
  const config = join(root, configName)
  const mapping = { dependency: 'kit-alias', name: 'ui-guide', source: genericSource }
  const configure = (mapped: Record<string, unknown>, projects = ['.']) => writeJson(config, { projects, mappings: [mapped] })
  configure(mapping)

  const lockPath = join(root, 'pnpm-lock.yaml')
  const sharedLock = join(root, 'skills-lock.json')
  const vendored = join(root, '.agents/skills/ui-guide/SKILL.md')
  const managerLock = readFileSync(lockPath, 'utf8')
  const drift = npx('check')
  expect(drift.status, drift.output).toBe(1)
  expect(drift.output).toContain(pinned)
  expect(existsSync(vendored)).toBe(false)
  expect(existsSync(sharedLock)).toBe(false)
  expect(readFileSync(lockPath, 'utf8')).toBe(managerLock)

  const sync = npx('sync')
  expect(sync.status, sync.output).toBe(0)
  expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(skillDocument)
  const originalLock = readFileSync(sharedLock, 'utf8')
  expect(JSON.parse(originalLock).skills['ui-guide']).toMatchObject({
    source: genericSource, ref: pinned, commit: pinned, computedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  const recheck = npx('check')
  expect(recheck.status, recheck.output).toBe(0)

  configure({ ...mapping, gitTag: 'release/{version}' })
  const tagged = npx('sync')
  expect(tagged.status, tagged.output).toBe(0)
  const taggedLock = readFileSync(sharedLock, 'utf8')
  expect(JSON.parse(taggedLock).skills['ui-guide']).toMatchObject({ ref: 'release/1.0.0', commit: pinned })
  gitIn(gitUpstream, 'tag', '-f', 'release/1.0.0', later)
  const mismatched = npx('check')
  expect(mismatched.status, mismatched.output).toBe(2)
  expect(mismatched.output).toMatch(/release\/1\.0\.0.*locked commit/)
  expect(readFileSync(sharedLock, 'utf8')).toBe(taggedLock)
  expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(skillDocument)
  expect(readFileSync(lockPath, 'utf8')).toBe(managerLock)

  // A separate repository follows the package version, even when the dependency is a Git pin.
  configure({ ...mapping, source })
  const separate = npx('sync')
  expect(separate.status, separate.output).toBe(0)
  const separateLock = readFileSync(sharedLock, 'utf8')
  expect(JSON.parse(separateLock).skills['ui-guide']).toMatchObject({ source, ref: 'v1.0.0', commit })

  configure(mapping)
  writeFileSync(lockPath, managerLock.replaceAll(pinned, later))
  const staleInstall = npx('check')
  expect(staleInstall.status, staleInstall.output).toBe(2)
  expect(staleInstall.output).toMatch(/installed package.*locked Git commit.*reinstall/i)
  expect(readFileSync(sharedLock, 'utf8')).toBe(separateLock)

  const currentLock = readFileSync(lockPath, 'utf8')
  writeFileSync(lockPath, currentLock.replaceAll(later, later.slice(0, 7)))
  const shortened = npx('sync')
  expect(shortened.status, shortened.output).toBe(2)
  expect(shortened.output).toMatch(/unverifiable Git resolution.*full Git commit pin/i)
  expect(readFileSync(sharedLock, 'utf8')).toBe(separateLock)
  expect(readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n')).toBe(skillDocument)
}, fixtureTimeout(120_000))

it('uses the pinned manifest behind a GitHub archive and rejects competing workspace pins', () => {
  const skill = join(githubUpstream, 'skills/ui-guide/SKILL.md')
  mkdirSync(join(skill, '..'), { recursive: true })
  gitIn(githubUpstream, 'init', '-q')
  const commitArgs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm']
  const packagePath = join(githubUpstream, 'package.json')
  writeJson(packagePath, { name: 'example-kit', version: '1.0.0' })
  writeFileSync(skill, skillDocument)
  gitIn(githubUpstream, 'add', '.')
  gitIn(githubUpstream, ...commitArgs, 'Add first skill')
  const pinned = gitIn(githubUpstream, 'rev-parse', 'HEAD')
  writeFileSync(skill, skillDocument.replace('Read me.', 'A different artifact.'))
  gitIn(githubUpstream, 'add', '.')
  gitIn(githubUpstream, ...commitArgs, 'Change skill')
  const later = gitIn(githubUpstream, 'rev-parse', 'HEAD')
  writeJson(packagePath, { name: 'example-kit', version: '2.0.0' })
  gitIn(githubUpstream, 'add', '.')
  gitIn(githubUpstream, ...commitArgs, 'Change package version')
  gitIn(githubUpstream, 'tag', 'moving')

  const root = join(temporary, 'GitHub consumer')
  const member = join(root, 'packages/member')
  const request = 'github:example/git-kit#moving'
  mkdirSync(member, { recursive: true })
  writeJson(join(root, 'package.json'), { name: 'root-kit', optionalDependencies: { kit: request } })
  writeJson(join(member, 'package.json'), { name: 'member-kit', dependencies: { kit: request } })
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: [packages/*]\n')
  // An omitted optional archive install needs no package-manager state.
  const archive = (commit: string) => `https://codeload.github.com/Example/Git-Kit/tar.gz/${commit}`
  const key = (commit: string) => `example-kit@${archive(commit)}`
  const lockPath = join(root, 'pnpm-lock.yaml')
  const lock = `lockfileVersion: '9.0'
importers:
  .:
    optionalDependencies:
      kit:
        specifier: '${request}'
        version: '${key(pinned)}'
  packages/member:
    dependencies:
      kit:
        specifier: '${request}'
        version: '${key(later)}'
packages:
  '${key(pinned)}':
    resolution: {gitHosted: true, tarball: '${archive(pinned)}'}
  '${key(later)}':
    resolution: {gitHosted: true, tarball: '${archive(later)}'}
`
  writeFileSync(lockPath, lock)

  const config = join(root, configName)
  const mapping = { dependency: 'kit', name: 'ui-guide' }
  writeJson(config, { projects: ['.'], mappings: [mapping] })
  const drift = command(root, ['check'])
  expect(drift.status, drift.output).toBe(1)
  expect(drift.output).toContain('Optional dependency kit@1.0.0 is omitted')
  expect(existsSync(join(root, 'node_modules'))).toBe(false)
  expect(existsSync(join(root, 'skills-lock.json'))).toBe(false)
  expect(readFileSync(lockPath, 'utf8')).toBe(lock)

  writeJson(config, { projects: ['.'], mappings: [{ ...mapping, source: 'git+ssh://git@github.com/EXAMPLE/GIT-KIT.git' }] })
  const sync = command(root, ['sync'])
  expect(sync.status, sync.output).toBe(0)
  const lockContents = readFileSync(join(root, 'skills-lock.json'), 'utf8')
  expect(JSON.parse(lockContents).skills['ui-guide']).toMatchObject({ source: 'example/git-kit', ref: pinned, commit: pinned })
  expect(readFileSync(join(root, '.agents/skills/ui-guide/SKILL.md'), 'utf8').replaceAll('\r\n', '\n')).toBe(skillDocument)

  writeJson(config, { projects: ['.'], mappings: [{ ...mapping, source: 'EXAMPLE/GIT-KIT' }] })
  const recheck = command(root, ['check'])
  expect(recheck.status, recheck.output).toBe(0)

  writeJson(config, { projects: ['.', 'member-kit', 'packages/member'], mappings: [mapping] })
  const conflict = command(root, ['check'])
  expect(conflict.status, conflict.output).toBe(2)
  expect(conflict.output).toContain('Conflicting Git resolutions of kit')
  expect(conflict.output).toContain(`root-kit at example/git-kit#${pinned}, member-kit at example/git-kit#${later}`)
  expect(readFileSync(join(root, 'skills-lock.json'), 'utf8')).toBe(lockContents)
  expect(readFileSync(lockPath, 'utf8')).toBe(lock)
  expect(existsSync(join(root, 'node_modules'))).toBe(false)
}, fixtureTimeout(30_000))
