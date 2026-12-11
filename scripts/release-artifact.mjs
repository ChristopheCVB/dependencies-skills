import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootstrapVersion, releaseRepository, requireTaggedRelease } from './release-identity.mjs'

const packageName = 'dependencies-skills'
const repository = `git+https://github.com/${releaseRepository}.git`
const [operation, directory] = process.argv.slice(2)
const {
  RELEASE_SHA, RELEASE_TAG, RELEASE_VERSION, RELEASE_INTEGRITY, RELEASE_BOOTSTRAP_REHEARSAL, GITHUB_OUTPUT,
} = process.env

function requireMatch(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: expected ${expected}, received ${actual}`)
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function artifactIdentity() {
  const sha = git('rev-parse', 'HEAD')
  if (RELEASE_SHA) requireMatch(sha, RELEASE_SHA, 'Checkout commit')

  const { name, version } = readJson('package.json')
  requireMatch(name, packageName, 'Package name')
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid package version: ${version}`)
  }
  if (RELEASE_TAG || RELEASE_VERSION || RELEASE_BOOTSTRAP_REHEARSAL === 'true') {
    requireTaggedRelease({ sha: RELEASE_SHA, tag: RELEASE_TAG, version: RELEASE_VERSION })
    requireMatch(version, RELEASE_VERSION, 'Package version')
    if (RELEASE_BOOTSTRAP_REHEARSAL === 'true') {
      requireMatch(version, bootstrapVersion, 'Bootstrap rehearsal version')
      // Create a runner-local tag only. An existing tag at a different SHA still fails verification.
      const existing = git('tag', '--list', RELEASE_TAG)
      if (!existing) git('tag', RELEASE_TAG, sha)
    }
    requireMatch(git('rev-parse', '--verify', `refs/tags/${RELEASE_TAG}^{commit}`), sha, 'Tagged commit')
  }
  return { name, version, tag: RELEASE_TAG || null, sha, filename: `${name}-${version}.tgz` }
}

function integrity(filename) {
  return 'sha512-' + createHash('sha512').update(readFileSync(join(directory, filename))).digest('base64')
}

async function pack(identity, metadataFile) {
  git('diff', '--quiet', 'HEAD', '--')
  mkdirSync(directory, { recursive: true })
  const output = execFileSync('npm', ['pack', '--json', '--pack-destination', directory], { encoding: 'utf8' })
  const [packed] = JSON.parse(output)
  requireMatch(packed.filename, identity.filename, 'Packed filename')
  const digest = integrity(identity.filename)
  requireMatch(packed.integrity, digest, 'npm pack integrity')

  const { list } = await import('tar')
  const chunks = []
  list({
    file: join(directory, identity.filename),
    sync: true,
    strict: true,
    onReadEntry(entry) {
      if (entry.path !== 'package/package.json') return
      entry.on('data', (chunk) => chunks.push(chunk))
    },
  })
  const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  requireMatch(manifest.name, identity.name, 'Packed package name')
  requireMatch(manifest.version, identity.version, 'Packed package version')
  requireMatch(manifest.repository?.url, repository, 'Packed repository URL')

  writeFileSync(metadataFile, JSON.stringify({ ...identity, integrity: digest }, null, 2) + '\n', { flag: 'wx' })
}

function verify(identity, metadataFile) {
  const metadata = readJson(metadataFile)
  for (const [key, expected] of Object.entries(identity)) {
    requireMatch(metadata[key], expected, `Artifact ${key}`)
  }
  const digest = integrity(identity.filename)
  requireMatch(digest, metadata.integrity, 'Tarball integrity')
  if (RELEASE_INTEGRITY) requireMatch(digest, RELEASE_INTEGRITY, 'Expected tarball integrity')
  if (GITHUB_OUTPUT) {
    const outputs = { ...identity, integrity: digest }
    appendFileSync(GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value ?? ''}\n`).join(''))
  }
}

if (!directory || !['pack', 'verify'].includes(operation)) {
  throw new Error('Usage: node scripts/release-artifact.mjs <pack|verify> <artifact-directory>')
}
const metadataFile = join(directory, 'artifact.json')
const identity = artifactIdentity()
if (operation === 'pack') await pack(identity, metadataFile)
verify(identity, metadataFile)
