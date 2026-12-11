import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const repository = fileURLToPath(new URL('../../', import.meta.url))
export const configName = 'dependencies-skills.json'
export const source = 'example/ui'
export const genericSource = 'https://git.example.test:8443/Team/Example'
export const skillDocument = '---\nname: ui-guide\ndescription: Example UI guide\n---\n\nRead me.\n'
export const eveSkillDocument = skillDocument.replace(
  '---\n\nRead me.',
  'allowed-tools: Bash\n---\n\nRead me.',
)

export function gitIn(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

export function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

export function createCliFixture() {
  const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-test-'))
  const upstream = join(temporary, 'upstream')
  const gitUpstream = join(temporary, 'Git upstream')
  const githubUpstream = join(temporary, 'GitHub upstream')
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

  function git(...args: string[]) {
    return gitIn(upstream, ...args)
  }

  function initialize() {
    mkdirSync(join(upstream, 'skills/ui-guide'), { recursive: true })
    git('init', '-q')
    writeFileSync(join(upstream, 'skills/ui-guide/SKILL.md'), skillDocument)
    git('add', '.')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Add skill',
    )
    const commit = git('rev-parse', 'HEAD')
    git('tag', 'v1.0.0')
    git('tag', '7.0.0')
    git('tag', 'release/1.0.0')
    writeFileSync(join(upstream, 'skills/ui-guide/SKILL.md'), eveSkillDocument)
    git('add', '.')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Add allowed tools',
    )
    git('tag', 'with-tools/1.0.0')
    return commit
  }

  function cleanup() {
    rmSync(temporary, { recursive: true, force: true })
  }

  return { temporary, gitUpstream, githubUpstream, env, git, initialize, cleanup }
}
