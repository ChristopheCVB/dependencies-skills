import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseRepository, releaseWorkflow, requireTaggedRelease, requireTrustedPublish, requireTrustedWorkflow } from './release-identity.mjs'

const [mode, directory, artifactDirectory] = process.argv.slice(2)
const env = process.env
const receiptFile = 'verified-release.json'

function requireId(value) {
  if (!/^[1-9]\d*$/.test(value)) throw new Error('Expected positive numeric Actions run and artifact IDs')
  return value
}

function requireIntegrity(value) {
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(value)) throw new Error('Expected SHA-512 SRI for a tested npm tarball')
  return value
}

function writeOutputs(outputs) {
  appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''))
}

function receiptName(artifactId) {
  return `npm-verified-${artifactId}`
}

function record() {
  requireTrustedWorkflow(env, 'push', 'refs/heads/main')
  const release = { sha: env.RELEASE_SHA, tag: env.RELEASE_TAG, version: env.RELEASE_VERSION }
  requireTaggedRelease(release)
  const runId = requireId(env.GITHUB_RUN_ID)
  const artifactId = requireId(env.RELEASE_ARTIFACT_ID)
  const integrity = requireIntegrity(env.RELEASE_INTEGRITY)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, receiptFile), JSON.stringify({ runId, artifactId, ...release, integrity }) + '\n', { flag: 'wx' })
}

async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${releaseRepository}/actions/${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${env.GH_TOKEN}`,
      'x-github-api-version': '2022-11-28',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`GitHub Actions lookup failed for ${path} (HTTP ${response.status})`)
  return response.json()
}

async function locate(runId, artifactId) {
  const [workflow, run, artifact, receipts] = await Promise.all([
    github('workflows/release-please.yml'),
    github(`runs/${runId}`),
    github(`artifacts/${artifactId}`),
    github(`runs/${runId}/artifacts?name=${receiptName(artifactId)}`),
  ])
  if (workflow?.path !== releaseWorkflow || !Number.isSafeInteger(workflow.id) ||
    String(run?.id) !== runId || run.workflow_id !== workflow.id ||
    run.repository?.full_name !== releaseRepository || run.head_repository?.full_name !== releaseRepository ||
    run.event !== 'push' || run.head_branch !== 'main' || run.status !== 'completed') {
    throw new Error('Expected a completed main push run of Release Please in the package repository')
  }
  if (String(artifact?.id) !== artifactId || String(artifact.workflow_run?.id) !== runId ||
    artifact.expired !== false || !/^npm-tarball-[1-9]\d*$/.test(artifact.name)) {
    throw new Error('The npm tarball artifact is unavailable in the original run')
  }
  if (receipts?.total_count !== 1 || receipts.artifacts?.length !== 1 ||
    receipts.artifacts[0].name !== receiptName(artifactId) || receipts.artifacts[0].expired !== false) {
    throw new Error('The original run has no unique verification receipt for this npm tarball')
  }
  writeOutputs({ 'receipt-id': requireId(String(receipts.artifacts[0].id)) })
}

function verify(runId, artifactId, release) {
  const receipt = JSON.parse(readFileSync(join(directory, receiptFile), 'utf8'))
  for (const [key, expected] of Object.entries({ runId, artifactId, ...release })) {
    if (receipt[key] !== expected) throw new Error(`Verification receipt ${key} does not match the requested release`)
  }
  const integrity = requireIntegrity(receipt.integrity)
  execFileSync(process.execPath, [
    fileURLToPath(new URL('./release-artifact.mjs', import.meta.url)), 'verify', artifactDirectory,
  ], {
    env: { ...env, RELEASE_SHA: release.sha, RELEASE_TAG: release.tag, RELEASE_VERSION: release.version,
      RELEASE_INTEGRITY: integrity, RELEASE_BOOTSTRAP_REHEARSAL: 'false', GITHUB_OUTPUT: '' },
    stdio: 'inherit',
  })
  writeOutputs({ 'run-id': runId, 'artifact-id': artifactId, ...release, integrity })
}

if (mode === 'record' && directory) {
  record()
} else if (mode === 'locate' || (mode === 'verify' && directory && artifactDirectory)) {
  const tag = env.GITHUB_REF?.slice('refs/tags/'.length)
  const release = { sha: env.GITHUB_SHA, tag, version: tag?.slice(1) }
  requireTrustedWorkflow(env, 'workflow_dispatch', `refs/tags/${tag}`)
  requireTrustedPublish(env, release)
  const runId = requireId(env.ORIGINAL_RUN_ID)
  const artifactId = requireId(env.ORIGINAL_ARTIFACT_ID)
  if (mode === 'locate') await locate(runId, artifactId)
  else verify(runId, artifactId, release)
} else {
  throw new Error('Usage: recover-release.mjs record <receipt-directory> | locate | verify <receipt-directory> <artifact-directory>')
}
