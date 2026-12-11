import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const registry = 'https://registry.npmjs.org'
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const [mode, artifactDirectory] = process.argv.slice(2)
const { RELEASE_SHA, RELEASE_TAG, RELEASE_VERSION, RELEASE_INTEGRITY } = process.env

if (!['publish', 'verify'].includes(mode) || !artifactDirectory ||
  !RELEASE_SHA || !RELEASE_TAG || !RELEASE_VERSION || !RELEASE_INTEGRITY) {
  throw new Error('Provide RELEASE_SHA, RELEASE_TAG, RELEASE_VERSION, and RELEASE_INTEGRITY to publish-npm.mjs <publish|verify> <artifact-directory>')
}

const directory = resolve(artifactDirectory)
execFileSync(process.execPath, [
  fileURLToPath(new URL('./release-artifact.mjs', import.meta.url)), 'verify', directory,
], { stdio: 'inherit' })
const { name, version, tag, sha, filename, integrity } = JSON.parse(readFileSync(join(directory, 'artifact.json'), 'utf8'))
if (!stableVersion.test(version)) throw new Error(`Expected a stable version, received ${version}`)
if (mode === 'publish' && (version === '1.0.0' || version.startsWith('0.'))) {
  throw new Error('Trusted publishing is reserved for versions after the interactive v1.0.0 bootstrap')
}

async function readRegistry() {
  const response = await fetch(`${registry}/${name}`, {
    headers: {
      accept: 'application/vnd.npm.install-v1+json',
      'cache-control': 'no-cache',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`Registry lookup failed for ${name} (HTTP ${response.status})`)
  const metadata = await response.json()
  const latest = metadata?.['dist-tags']?.latest
  const versions = metadata?.versions
  if (metadata?.name !== name || typeof latest !== 'string' || !stableVersion.test(latest) ||
    versions?.[latest]?.name !== name || versions[latest].version !== latest) {
    throw new Error(`Invalid registry metadata for ${name}`)
  }
  const exact = Object.hasOwn(versions, version)
  if (exact) {
    const entry = versions[version]
    if (entry?.name !== name || entry.version !== version) throw new Error(`Invalid registry entry for ${name}@${version}`)
    if (entry.dist?.integrity !== integrity) throw new Error(`Registry integrity mismatch for ${name}@${version}`)
  }
  const parts = version.split('.').map(BigInt)
  const difference = latest.split('.').map((part, index) => BigInt(part) - parts[index]).find((part) => part !== 0n) ?? 0n
  if (difference > 0n) throw new Error(`Registry latest ${latest} is ahead of ${version}`)
  return { latest, exact }
}

function reportPublished({ latest, exact }) {
  if (!exact || latest !== version) throw new Error(`Expected ${name}@${version} as latest, received ${latest}`)
  process.stdout.write(`Verified ${name}@${version} as latest with ${integrity} from ${tag} (${sha})\n`)
}

let published = await readRegistry()
if (mode === 'publish' && !published.exact) {
  const result = spawnSync('npm', [
    'publish', `./${filename}`, '--access', 'public', '--tag', 'latest', '--registry', registry, '--ignore-scripts',
  ], { cwd: directory, stdio: 'inherit' })
  if (result.status !== 0) {
    process.stderr.write(`npm publish returned ${result.error ?? result.signal ?? result.status}. Checking whether the registry accepted the tarball.\n`)
  }

  for (const delay of [0, 1000, 3000, 6000, 10000]) {
    if (delay) await setTimeout(delay)
    published = await readRegistry()
    if (published.exact && published.latest === version) break
  }
}
reportPublished(published)
