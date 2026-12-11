import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Parser } from 'tar'
import { isRecord } from '../config.js'
import { fullCommit, type GitRepository } from '../sources/repository.js'

const manifestLimit = 1024 * 1024

async function downloadArchive(
  path: string,
  repository: GitRepository,
  ref: string,
  integrity: string,
) {
  const [, algorithm, digest] =
    /^(sha1|sha256|sha384|sha512)-([a-z0-9+/]+={0,2})$/i.exec(integrity) ?? []
  const guidance = 'Regenerate bun.lock with bun install.'
  if (!algorithm)
    throw new Error(`Invalid GitHub archive integrity for ${repository.source}#${ref}. ${guidance}`)

  // Bun hashes the original compressed REST tarball.
  const hash = createHash(algorithm)
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repository.source}/tarball/${ref}`,
      {
        signal: AbortSignal.timeout(60_000),
      },
    )
    if (!response.ok || !response.body) throw new Error(`GitHub returned HTTP ${response.status}`)
    await pipeline(
      response.body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk)
          yield chunk
        }
      },
      createWriteStream(path, { flags: 'wx' }),
    )
  } catch (error) {
    throw new Error(
      `Could not download the GitHub archive for ${repository.source}#${ref}. ${guidance}`,
      { cause: error },
    )
  }

  if (hash.digest('base64') !== digest) {
    throw new Error(
      `GitHub archive integrity mismatch for ${repository.source}#${ref}. ${guidance}`,
    )
  }
}

async function readArchiveManifest(archive: string, marker: string) {
  let version: string | undefined
  let packageName: string | undefined
  let commit: string | undefined
  const manifestPath = `${marker}/package.json`
  // Read one manifest in memory without extracting archive entries.
  const parser = new Parser({
    strict: true,
    onReadEntry(entry) {
      const path = entry.path.replace(/\/$/, '')
      const parts = path.split('/')
      if (
        parts[0] !== marker ||
        parts.some(part => !part || part === '.' || part === '..' || /[\\\0]/.test(part)) ||
        (path === marker && entry.type !== 'Directory')
      ) {
        throw new Error('Unsafe or unexpected archive path')
      }
      if (path === manifestPath) {
        if (packageName !== undefined || entry.type !== 'File' || entry.size > manifestLimit) {
          throw new Error('Invalid root package manifest entry')
        }
        commit = entry.globalExtended?.comment?.toLowerCase()
        const contents: Buffer[] = []
        entry.on('data', (chunk: Buffer) => contents.push(chunk))
        entry.on('end', () => {
          const manifest: unknown = JSON.parse(Buffer.concat(contents).toString('utf8'))
          if (
            !isRecord(manifest) ||
            typeof manifest.name !== 'string' ||
            typeof manifest.version !== 'string'
          ) {
            throw new Error('Invalid package manifest')
          }
          packageName = manifest.name
          version = manifest.version
        })
      }
      entry.resume()
    },
  })
  for await (const chunk of createReadStream(archive)) parser.write(chunk)
  parser.end()
  if (!packageName || !version) throw new Error('Missing root package manifest')
  return { commit, packageName, version }
}

export async function readBunGitHubArchive(
  repository: GitRepository,
  ref: string,
  marker: string,
  integrity: string,
) {
  const directory = mkdtempSync(join(tmpdir(), 'dependencies-skills-bun-archive-'))
  const path = join(directory, 'archive.tar.gz')
  try {
    await downloadArchive(path, repository, ref, integrity)
    const manifest = await readArchiveManifest(path, marker).catch((error: unknown) => {
      throw new Error(
        `Could not read the GitHub archive manifest for ${repository.source}#${ref}. Regenerate bun.lock with bun install.`,
        { cause: error },
      )
    })
    const { commit } = manifest
    if (!commit || !fullCommit.test(commit) || !commit.startsWith(ref)) {
      throw new Error(
        `Could not verify the GitHub archive commit for ${repository.source}#${ref}. Regenerate bun.lock with bun install.`,
      )
    }
    return { ...manifest, commit }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
