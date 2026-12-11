import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { list } from 'tar'
import { afterAll, beforeAll, expect, inject, it } from 'vitest'
import {
  configName,
  createCliFixture,
  genericSource,
  gitIn,
  repository,
  skillDocument,
  source,
  writeJson,
} from '../fixtures/cli.js'
import { fixtureTimeout } from '../fixtures/fixture-timeout.js'
import { runFixtureCommand, runPackedCli } from '../fixtures/packed-cli.js'

const { temporary, gitUpstream, env, initialize, cleanup } = createCliFixture()
let commit: string

beforeAll(() => {
  commit = initialize()
})
afterAll(cleanup)

function call(cwd: string, bin: string, args: string[]) {
  return runFixtureCommand(cwd, bin, args, env)
}

it(
  'runs help, version, check, sync, and recheck from the packed CLI via npx',
  () => {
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
        if (
          ['package/package.json', 'package/dist/cli.js', 'package/LICENSE'].includes(entry.path)
        ) {
          entry.on('data', chunk => chunks.push(chunk))
        }
      },
    })
    expect([...archive.keys()]).toEqual(
      expect.arrayContaining([
        'package/dist/cli.js',
        'package/dist/config.js',
        'package/dist/installed.js',
        'package/dist/package-managers/pnpm.js',
        'package/dist/project.js',
        'package/dist/sources/git.js',
        'package/package.json',
        'package/README.md',
        'package/LICENSE',
      ]),
    )
    expect(
      [...archive.keys()].every(path =>
        /^package\/(dist\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.js|package\.json|README\.md|LICENSE|NOTICE(?:\.md)?)$/.test(
          path,
        ),
      ),
    ).toBe(true)
    const contents = (path: string) => Buffer.concat(archive.get(path) ?? []).toString('utf8')
    expect(contents('package/dist/cli.js')).toMatch(/^#!\/usr\/bin\/env node\r?\n/)
    expect(contents('package/LICENSE')).toMatch(/^MIT License/)
    const manifest = JSON.parse(contents('package/package.json'))
    const expectedVersion = JSON.parse(
      readFileSync(join(repository, 'package.json'), 'utf8'),
    ).version
    expect(manifest).toMatchObject({
      name: 'dependencies-skills',
      version: expectedVersion,
      license: 'MIT',
      bin: { 'dependencies-skills': './dist/cli.js' },
    })

    const root = join(temporary, 'packed consumer')
    const managerLock = join(root, 'pnpm-lock.yaml')
    const sharedLock = join(root, 'skills-lock.json')
    const otherSkill = join(root, '.agents/skills/independent')
    const vendored = join(root, '.agents/skills/ui-guide/SKILL.md')
    const unrelated = {
      source: 'other/skill',
      sourceType: 'github',
      ref: 'v1',
      computedHash: 'unrelated-entry',
    }
    mkdirSync(otherSkill, { recursive: true })
    writeFileSync(join(otherSkill, 'SKILL.md'), 'Independent skill')
    writeJson(sharedLock, { version: 2, skills: { independent: unrelated } })
    writeJson(join(root, 'package.json'), {
      name: 'fixture-consumer',
      packageManager: 'pnpm@10.34.9',
      dependencies: { 'is-number': '7.0.0' },
    })
    writeJson(join(root, configName), {
      projects: ['.'],
      mappings: [{ dependency: 'is-number', name: 'ui-guide', source }],
    })
    const installArgs = [
      'install',
      '--ignore-scripts',
      '--store-dir',
      join(temporary, 'pnpm-store'),
    ]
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
      'ui-guide': {
        source,
        ref: '7.0.0',
        commit,
        computedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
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

    writeFileSync(
      join(packagePath, 'SKILL.md'),
      skillDocument.replace('ui-guide', 'different-guide'),
    )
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
  },
  fixtureTimeout(120_000),
)

it(
  'vendors the exact generic Git commit through the packed CLI after the dependency tag moves',
  () => {
    const skill = join(gitUpstream, 'skills/ui-guide/SKILL.md')
    mkdirSync(join(skill, '..'), { recursive: true })
    gitIn(gitUpstream, 'init', '-q')
    writeJson(join(gitUpstream, 'package.json'), {
      name: 'example-kit',
      version: '1.0.0',
      files: [],
    })
    writeFileSync(skill, skillDocument)
    gitIn(gitUpstream, 'add', '.')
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
    gitIn(gitUpstream, ...commitArgs, 'Add first skill')
    const pinned = gitIn(gitUpstream, 'rev-parse', 'HEAD')
    gitIn(
      gitUpstream,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'tag.gpgsign=false',
      'tag',
      '-a',
      'release/1.0.0',
      '-m',
      'Initial release',
    )
    gitIn(gitUpstream, 'tag', 'moving')

    const root = join(temporary, 'packed Git consumer')
    mkdirSync(root)
    writeJson(join(root, 'package.json'), {
      name: 'git-consumer',
      packageManager: 'pnpm@10.34.9',
      dependencies: { 'kit-alias': `git+${genericSource}#moving` },
    })
    const installArgs = [
      'install',
      '--ignore-scripts',
      '--store-dir',
      join(temporary, 'pnpm-store'),
    ]
    const lock = call(root, 'pnpm', [...installArgs, '--lockfile-only'])
    expect(lock.status, lock.output).toBe(0)
    const install = call(root, 'pnpm', [...installArgs, '--frozen-lockfile'])
    expect(install.status, install.output).toBe(0)

    writeFileSync(
      skill,
      skillDocument.replace('Read me.', 'New content at the same package version.'),
    )
    gitIn(gitUpstream, 'add', '.')
    gitIn(gitUpstream, ...commitArgs, 'Change skill')
    const later = gitIn(gitUpstream, 'rev-parse', 'HEAD')
    gitIn(gitUpstream, 'tag', '-f', 'moving')
    gitIn(gitUpstream, 'tag', 'v1.0.0')

    const npx = (...args: string[]) => runPackedCli(root, args, env)
    const config = join(root, configName)
    const mapping = { dependency: 'kit-alias', name: 'ui-guide', source: genericSource }
    const configure = (mapped: Record<string, unknown>, projects = ['.']) =>
      writeJson(config, { projects, mappings: [mapped] })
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
      source: genericSource,
      ref: pinned,
      commit: pinned,
      computedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    const recheck = npx('check')
    expect(recheck.status, recheck.output).toBe(0)

    configure({ ...mapping, gitTag: 'release/{version}' })
    const tagged = npx('sync')
    expect(tagged.status, tagged.output).toBe(0)
    const taggedLock = readFileSync(sharedLock, 'utf8')
    expect(JSON.parse(taggedLock).skills['ui-guide']).toMatchObject({
      ref: 'release/1.0.0',
      commit: pinned,
    })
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
    expect(JSON.parse(separateLock).skills['ui-guide']).toMatchObject({
      source,
      ref: 'v1.0.0',
      commit,
    })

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
  },
  fixtureTimeout(120_000),
)
