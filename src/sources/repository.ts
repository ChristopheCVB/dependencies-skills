export interface GitRepository {
  identity: string
  source: string
  locator: string
  github: boolean
}

export const fullCommit = /^[a-f0-9]{40}$/i
const githubPath = /^[\w-]+\/[\w-][\w.-]*$/

export function gitRepository(input: string): GitRepository | undefined {
  if (!input || /[\s\\#]/.test(input) || input.startsWith('-')) return
  const shorthand = input.replace(/^github:/, '')
  if (githubPath.test(shorthand))
    return gitRepository(`https://github.com/${shorthand.replace(/\.git$/, '')}.git`)

  const locator = input.replace(/^git\+/, '')
  const ssh = /^(?<user>[\w.-]+)@(?<host>[^/:]+):(?<path>[^/].*)$/.exec(locator)?.groups
  const url = URL.parse(ssh ? `ssh://${ssh.user}@${ssh.host}/${ssh.path}` : locator)
  if (!url || !['https:', 'http:', 'ssh:', 'git:', 'file:'].includes(url.protocol)) return
  if (url.protocol !== 'file:' && !url.hostname) return
  url.hostname = url.hostname.toLowerCase()
  if (
    (url.protocol === 'ssh:' && url.port === '22') ||
    (url.protocol === 'git:' && url.port === '9418')
  )
    url.port = ''
  const path = url.pathname.replace(/\/+$/, '')
  if (!path || path === '/') return

  const github =
    (url.hostname === 'github.com' && !url.port) ||
    (url.protocol === 'ssh:' && url.hostname === 'ssh.github.com' && url.port === '443')
  if (github) {
    const source = path
      .slice(1)
      .replace(/\.git$/, '')
      .toLowerCase()
    if (!githubPath.test(source)) return
    return { identity: `github.com/${source}`, source, locator, github }
  }

  url.username = ''
  url.password = ''
  url.search = ''
  url.pathname = path
  const identity = url.protocol === 'file:' ? url.href : `${url.host}${path.replace(/\.git$/, '')}`
  return { identity, source: url.href, locator, github }
}

export function githubArchive(input: string) {
  const url = URL.parse(input)
  if (
    !url ||
    url.origin !== 'https://codeload.github.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return
  const match = /^\/([\w-]+\/[\w-][\w.-]*)\/(?:tar\.gz|legacy\.tar\.gz|zip)\/([a-f0-9]{40})$/i.exec(
    url.pathname,
  )
  if (!match) return
  return {
    repository: gitRepository(`https://github.com/${match[1]}.git`)!,
    commit: match[2].toLowerCase(),
  }
}
