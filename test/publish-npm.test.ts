import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/publish-npm.mjs', import.meta.url))
const name = 'dependencies-skills'
const version = '1.0.1'
const tag = `v${version}`
const filename = `${name}-${version}.tgz`
const tarball = 'fixture package bytes verified by CI'
const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64')
const repository = 'ChristopheCVB/dependencies-skills'
const workflow = `${repository}/.github/workflows/release-please.yml`
let directory: string
let artifact: string
let sha: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dependencies-skills-publish-test-'))
  artifact = join(directory, 'release artifact')
  mkdirSync(artifact)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim()
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version }))
  git('init', '-q')
  git('add', 'package.json')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Release fixture')
  git('tag', tag)
  sha = git('rev-parse', 'HEAD')
  writeFileSync(join(artifact, filename), tarball)
  writeFileSync(join(artifact, 'artifact.json'), JSON.stringify({ name, version, tag, sha, filename, integrity }))
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

function run(responses: unknown[], publishStatus = 0, githubContext: Record<string, string> = {}) {
  const preload = join(directory, 'mock-registry.mjs')
  writeFileSync(preload, `
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'

    const pending = ${JSON.stringify(responses)}
    globalThis.fetch = async (url) => {
      if (String(url) !== 'https://registry.npmjs.org/dependencies-skills') throw new Error('Unexpected registry ' + url)
      if (!pending.length) throw new Error('Registry queried too many times')
      const body = pending.shift()
      if (typeof body === 'number') return new Response(null, { status: body })
      return Response.json(body)
    }

    const spawn = childProcess.spawnSync
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'npm') return spawn(command, args, options)
      process.stdout.write('npm mutation ' + JSON.stringify(args) + '\\n')
      return { status: ${publishStatus} }
    }
    syncBuiltinESMExports()
  `)
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, 'publish', artifact], {
    cwd: directory,
    env: {
      ...process.env,
      RELEASE_SHA: sha,
      RELEASE_TAG: tag,
      RELEASE_VERSION: version,
      RELEASE_INTEGRITY: integrity,
      RELEASE_BOOTSTRAP_REHEARSAL: 'false',
      GITHUB_OUTPUT: '',
      GITHUB_REPOSITORY: repository,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_WORKFLOW_REF: `${workflow}@refs/heads/main`,
      GITHUB_SHA: sha,
      ...githubContext,
    },
    encoding: 'utf8',
  })
}

function metadata(latest: string, exactIntegrity?: string) {
  const entry = (version: string, integrity: string) => ({ name, version, dist: { integrity } })
  return {
    name,
    'dist-tags': { latest },
    versions: {
      [latest]: entry(latest, integrity),
      ...(exactIntegrity && { [version]: entry(version, exactIntegrity) }),
    },
  }
}

it('rejects a push that would attach the wrong source commit to npm provenance', () => {
  const result = run([], 0, { GITHUB_SHA: '0'.repeat(40) })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('GitHub workflow SHA must match the tested release commit')
  expect(result.stdout).not.toContain('npm mutation')
})

it('allows a dispatch on the exact tested tag to publish the tested tarball', () => {
  const result = run([metadata('1.0.0'), metadata(version, integrity)], 0, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: `refs/tags/${tag}`,
    GITHUB_WORKFLOW_REF: `${workflow}@refs/tags/${tag}`,
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout.match(/npm mutation/g)).toHaveLength(1)
})

it.each([
  { GITHUB_EVENT_NAME: 'workflow_dispatch' },
  { GITHUB_REPOSITORY: 'some-fork/dependencies-skills' },
  { GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main` },
])('rejects publishing outside the trusted workflow context (%j)', (context) => {
  const result = run([], 0, context)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Expected the trusted Release Please workflow')
  expect(result.stdout).not.toContain('npm mutation')
})

it('blocks publication when the exact npm version has different bytes', () => {
  const result = run([metadata('1.0.0', 'sha512-other-bytes')])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Registry integrity mismatch')
  expect(result.stdout).not.toContain('npm mutation')
})

it('accepts a retry of the same version and bytes without publishing again', () => {
  const result = run([metadata(version, integrity)])
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain(`Verified ${name}@${version} as latest with ${integrity}`)
  expect(result.stdout).not.toContain('npm mutation')
})

it('publishes the tested tarball once and verifies the registry after an ambiguous failure', () => {
  const result = run([metadata('1.0.0'), metadata(version, integrity)], 1)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout.match(/npm mutation/g)).toHaveLength(1)
  expect(result.stdout).toContain(JSON.stringify([
    'publish', `./${filename}`, '--access', 'public', '--tag', 'latest',
    '--registry', 'https://registry.npmjs.org', '--ignore-scripts',
  ]))
  expect(result.stdout).toContain(`Verified ${name}@${version} as latest with ${integrity}`)
})

it.each([undefined, integrity])('leaves a newer latest untouched when the exact version has integrity %s', (exactIntegrity) => {
  const result = run([metadata('1.0.2', exactIntegrity)])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Registry latest 1.0.2 is ahead of 1.0.1')
  expect(result.stdout).not.toContain('npm mutation')
})

it.each([404, 429, 503])('stops without publishing when the registry returns HTTP %s', (status) => {
  const result = run([status])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(`Registry lookup failed for ${name} (HTTP ${status})`)
  expect(result.stdout).not.toContain('npm mutation')
})
