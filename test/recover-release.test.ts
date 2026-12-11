import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/recover-release.mjs', import.meta.url))
const repository = 'ChristopheCVB/dependencies-skills'
const workflowPath = '.github/workflows/release-please.yml'
const workflow = `${repository}/${workflowPath}`
const name = 'dependencies-skills'
const version = '1.0.1'
const tag = `v${version}`
const filename = `${name}-${version}.tgz`
const contents = 'fixture package bytes verified by CI'
const integrity = 'sha512-' + createHash('sha512').update(contents).digest('base64')
const runId = '12345'
const artifactId = '45678'
const receiptId = '98765'
const workflowId = 321
let cwd: string
let artifact: string
let receipt: string
let sha: string
let outputs: string

function git(...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'dependencies-skills-recover-test-'))
  artifact = join(cwd, 'tested tarball')
  receipt = join(cwd, 'verified release')
  outputs = join(cwd, 'outputs')
  mkdirSync(artifact)
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name, version }))
  git('init', '-q')
  git('add', 'package.json')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Release fixture')
  git('tag', tag)
  sha = git('rev-parse', 'HEAD')
  writeFileSync(join(artifact, filename), contents)
  writeFileSync(join(artifact, 'artifact.json'), JSON.stringify({ name, version, tag, sha, filename, integrity }))
})

afterEach(() => rmSync(cwd, { force: true, recursive: true }))

function run(args: string[], env: Record<string, string> = {}, preload?: string) {
  return spawnSync(process.execPath, [...(preload ? ['--import', pathToFileURL(preload).href] : []), script, ...args], {
    cwd,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REPOSITORY: repository,
      GITHUB_REF: `refs/tags/${tag}`,
      GITHUB_WORKFLOW_REF: `${workflow}@refs/tags/${tag}`,
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: outputs,
      ORIGINAL_RUN_ID: runId,
      ORIGINAL_ARTIFACT_ID: artifactId,
      RELEASE_BOOTSTRAP_REHEARSAL: 'false',
      GH_TOKEN: 'fixture-token',
      ...env,
    },
    encoding: 'utf8',
  })
}

function record() {
  return run(['record', receipt], {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: `${workflow}@refs/heads/main`,
    GITHUB_SHA: 'f'.repeat(40),
    GITHUB_RUN_ID: runId,
    RELEASE_ARTIFACT_ID: artifactId,
    RELEASE_SHA: sha,
    RELEASE_TAG: tag,
    RELEASE_VERSION: version,
    RELEASE_INTEGRITY: integrity,
  })
}

const runEndpoint = `runs/${runId}`
const artifactEndpoint = `artifacts/${artifactId}`
const receiptEndpoint = `${runEndpoint}/artifacts?name=npm-verified-${artifactId}`
const originalRun = {
  id: Number(runId),
  workflow_id: workflowId,
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  event: 'push',
  head_branch: 'main',
  status: 'completed',
  conclusion: 'failure',
}
const originalArtifact = { id: Number(artifactId), workflow_run: { id: Number(runId) }, expired: false, name: 'npm-tarball-1' }

function locate(overrides: Record<string, unknown> = {}, context: Record<string, string> = {}) {
  const preload = join(cwd, 'mock-github.mjs')
  const responses = {
    'workflows/release-please.yml': { id: workflowId, path: workflowPath },
    [runEndpoint]: originalRun,
    [artifactEndpoint]: originalArtifact,
    [receiptEndpoint]: {
      total_count: 1,
      artifacts: [{ id: Number(receiptId), name: `npm-verified-${artifactId}`, expired: false }],
    },
    ...overrides,
  }
  writeFileSync(preload, `
    const responses = ${JSON.stringify(responses)}
    globalThis.fetch = async (url, options) => {
      const base = ${JSON.stringify(`https://api.github.com/repos/${repository}/actions/`)}
      if (!url.startsWith(base) || options.headers.authorization !== 'Bearer fixture-token') throw new Error('Unexpected API request')
      const endpoint = url.slice(base.length)
      if (!Object.hasOwn(responses, endpoint)) throw new Error('Unexpected endpoint ' + endpoint)
      return Response.json(responses[endpoint])
    }
  `)
  return run(['locate'], context, preload)
}

it('locates the tested artifact receipt even when an independent original job failed', () => {
  const result = locate()
  expect(result.status, result.stderr).toBe(0)
  expect(readFileSync(outputs, 'utf8')).toBe(`receipt-id=${receiptId}\n`)
})

it.each([
  ['run from a different workflow', { [runEndpoint]: { ...originalRun, workflow_id: 1 } }, 'completed main push run'],
  ['run from a different repo', { [runEndpoint]: { ...originalRun, head_repository: { full_name: 'fork/repo' } } }, 'completed main push run'],
  ['bootstrap rehearsal run', { [runEndpoint]: { ...originalRun, event: 'workflow_dispatch' } }, 'completed main push run'],
  ['different run’s artifact', { [artifactEndpoint]: { ...originalArtifact, workflow_run: { id: 2 } } }, 'unavailable in the original run'],
  ['expired artifact', { [artifactEndpoint]: { ...originalArtifact, expired: true } }, 'unavailable in the original run'],
  ['artifact with no success receipt', { [receiptEndpoint]: { total_count: 0, artifacts: [] } }, 'no unique verification receipt'],
])('rejects %s', (_name, overrides, diagnostic) => {
  const result = locate(overrides)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(diagnostic)
  expect(existsSync(outputs)).toBe(false)
})

it.each([
  ['refs/heads/main', 'trusted Release Please workflow'],
  ['refs/tags/v1.0.0', 'interactive v1.0.0 bootstrap'],
  ['refs/tags/v1.0.1-beta.0', 'matching stable release tag and version'],
])('rejects dispatch on %s', (ref, diagnostic) => {
  const result = locate({}, { GITHUB_REF: ref, GITHUB_WORKFLOW_REF: `${workflow}@${ref}` })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(diagnostic)
  expect(existsSync(outputs)).toBe(false)
})

it('recovers the exact tarball from a verified push with a different workflow SHA', () => {
  const recorded = record()
  expect(recorded.status, recorded.stderr).toBe(0)
  const result = run(['verify', receipt, artifact])
  expect(result.status, result.stderr).toBe(0)
  expect(readFileSync(outputs, 'utf8')).toContain(`artifact-id=${artifactId}\nsha=${sha}\ntag=${tag}\nversion=${version}\nintegrity=${integrity}\n`)
  expect(readFileSync(join(artifact, filename), 'utf8')).toBe(contents)
})

it('rejects altered tarball bytes even if the packaged metadata matches the altered bytes', () => {
  const recorded = record()
  expect(recorded.status, recorded.stderr).toBe(0)
  const replacement = 'tampered artifact bytes'
  writeFileSync(join(artifact, filename), replacement)
  const alteredIntegrity = 'sha512-' + createHash('sha512').update(replacement).digest('base64')
  writeFileSync(join(artifact, 'artifact.json'), JSON.stringify({ name, version, tag, sha, filename, integrity: alteredIntegrity }))
  const result = run(['verify', receipt, artifact])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Expected tarball integrity')
  expect(existsSync(outputs)).toBe(false)
})

it('rejects a receipt bound to a different tarball ID', () => {
  const recorded = record()
  expect(recorded.status, recorded.stderr).toBe(0)
  const result = run(['verify', receipt, artifact], { ORIGINAL_ARTIFACT_ID: '54983' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Verification receipt artifactId does not match')
  expect(existsSync(outputs)).toBe(false)
})

it('rejects a release tag that moved after the tested artifact was recorded', () => {
  const recorded = record()
  expect(recorded.status, recorded.stderr).toBe(0)
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'After test')
  git('tag', '-f', tag)
  git('checkout', '--detach', sha)
  const result = run(['verify', receipt, artifact])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Tagged commit')
  expect(existsSync(outputs)).toBe(false)
})
