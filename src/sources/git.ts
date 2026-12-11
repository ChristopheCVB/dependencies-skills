import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { isRecord } from '../config.js'
import { fullCommit, githubArchive, gitRepository, type GitRepository } from './repository.js'

export interface LockedGit {
  repository: GitRepository
  commit: string
}

export function lockedGit(locator: string, commit: string): LockedGit | undefined {
  const repository = gitRepository(locator)
  if (repository && fullCommit.test(commit)) return { repository, commit: commit.toLowerCase() }
}

export function gitPinFromResolution(resolved: string): LockedGit | undefined {
  const [locator, commit, extra] = resolved.split('#')
  return (
    githubArchive(resolved) ??
    (commit && extra === undefined ? lockedGit(locator, commit) : undefined)
  )
}

function git(cwd: string, args: string[]) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file:git:http:https:ssh',
  }
  // Git hooks can export paths that override the working directory.
  for (const key of [
    'GIT_DIR',
    'GIT_COMMON_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_QUARANTINE_PATH',
    'GIT_SHALLOW_FILE',
    'GIT_NAMESPACE',
  ])
    delete env[key]
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  }).trim()
}

export function gitTagCommits(repository: GitRepository, tags: string[], cwd: string) {
  const refs = tags.map(tag => `refs/tags/${tag}`)
  let output: string
  try {
    output = git(cwd, [
      'ls-remote',
      '--tags',
      '--',
      repository.locator,
      ...refs.flatMap(ref => [ref, `${ref}^{}`]),
    ])
  } catch {
    throw new Error(`Could not read Git tags from ${repository.source}`)
  }
  const commits = new Map(
    output.split('\n').map(line => {
      const [commit, ref] = line.split('\t')
      return [ref, commit.toLowerCase()]
    }),
  )
  return new Map(
    tags.map((tag, index) => {
      const ref = refs[index]
      const commit = commits.get(`${ref}^{}`) ?? commits.get(ref)
      return [tag, commit && fullCommit.test(commit) ? commit : undefined]
    }),
  )
}

export function withPinnedGitRepository<T>(pin: LockedGit, read: (directory: string) => T): T {
  if (!fullCommit.test(pin.commit)) throw new Error('Expected a full locked Git commit')
  const directory = mkdtempSync(join(tmpdir(), 'dependencies-skills-git-'))
  try {
    try {
      git(directory, ['init', '--quiet', '--bare', '--template='])
      git(directory, [
        'fetch',
        '--quiet',
        '--depth=1',
        '--no-tags',
        '--no-recurse-submodules',
        '--',
        pin.repository.locator,
        pin.commit,
      ])
      if (git(directory, ['rev-parse', 'FETCH_HEAD^{commit}']) !== pin.commit)
        throw new Error('Commit mismatch')
      git(directory, ['update-ref', 'HEAD', pin.commit])
    } catch {
      throw new Error(
        `Could not verify Git commit ${pin.commit} in ${pin.repository.source}. Ensure the locked commit is available or regenerate the package manager lockfile.`,
      )
    }
    return read(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export function readLockedGitManifest(pin: LockedGit, manifestPath = 'package.json') {
  if (
    posix.normalize(manifestPath) !== manifestPath ||
    posix.isAbsolute(manifestPath) ||
    manifestPath.startsWith('../')
  ) {
    throw new Error('Invalid manifest path for Git evidence')
  }
  return withPinnedGitRepository(pin, directory => {
    try {
      const manifest: unknown = JSON.parse(
        git(directory, ['show', `${pin.commit}:${manifestPath}`]),
      )
      if (
        isRecord(manifest) &&
        typeof manifest.name === 'string' &&
        typeof manifest.version === 'string'
      ) {
        return { version: manifest.version, packageName: manifest.name }
      }
    } catch {
      // The pinned package manifest has to be present and valid JSON.
    }
    throw new Error(
      `Could not read a package manifest from Git commit ${pin.commit} in ${pin.repository.source}`,
    )
  })
}
