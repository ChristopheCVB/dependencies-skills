import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [version, tarball] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  throw new Error('Usage: node scripts/smoke-npm.mjs <version> [local-tarball]')
}

const packageName = 'dependencies-skills'
const spec = tarball ? resolve(tarball) : `${packageName}@${version}`
const dependency = 'is-number'
const source = 'example/math'
const skill = 'math-guide'
const document = `---\nname: ${skill}\ndescription: Example math guide\n---\n\nRead me.\n`
const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-release-smoke-'))
const upstream = join(temporary, 'upstream')
const working = join(temporary, 'npm consumer')
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstream).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: `https://github.com/${source}.git`,
}
const npmOptions = ['--registry', 'https://registry.npmjs.org', '--cache', join(temporary, 'npm-cache')]

function run(cwd, command, args, expectedStatus = 0) {
  // On native Windows, invoke the npm and npx scripts installed alongside Node.
  if (process.platform === 'win32' && ['npm', 'npx'].includes(command)) {
    args = [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', `${command}-cli.js`), ...args]
    command = process.execPath
  }
  const { stdout, stderr, status, error } = spawnSync(command, args, { cwd, env, encoding: 'utf8' })
  if (error) throw error
  if (status !== expectedStatus) {
    throw new Error(`${command} ${args.join(' ')} returned ${status}, expected ${expectedStatus}\n${stdout}${stderr}`)
  }
  return stdout.trim()
}

function cli(args, expectedStatus) {
  return run(working, 'npx', [...npmOptions, '--yes', '--package', spec, '--', packageName, ...args], expectedStatus)
}

try {
  const skillDirectory = join(upstream, 'skills', skill)
  mkdirSync(skillDirectory, { recursive: true })
  writeFileSync(join(skillDirectory, 'SKILL.md'), document)
  run(upstream, 'git', ['init', '-q'])
  run(upstream, 'git', ['add', '.'])
  run(upstream, 'git', ['-c', 'user.name=Smoke test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add fixture skill'])
  const commit = run(upstream, 'git', ['rev-parse', 'HEAD'])
  run(upstream, 'git', ['tag', 'v7.0.0'])

  mkdirSync(working)
  writeFileSync(join(working, 'package.json'), JSON.stringify({
    name: 'release-smoke-test', private: true, dependencies: { [dependency]: '7.0.0' },
  }))
  writeFileSync(join(working, 'dependencies-skills.json'), JSON.stringify({
    projects: ['.'], mappings: [{ dependency, name: skill, source }],
  }))
  run(working, 'npm', [...npmOptions, 'install', '--ignore-scripts', '--no-audit', '--no-fund'])
  const npmLock = join(working, 'package-lock.json')
  const originalLock = readFileSync(npmLock, 'utf8')
  const skillsLock = join(working, 'skills-lock.json')

  const actualVersion = cli(['--version'])
  if (actualVersion !== version) throw new Error(`CLI version is ${actualVersion}, expected ${version}`)
  cli(['check'], 1)
  if (existsSync(join(working, '.agents')) || existsSync(skillsLock) || readFileSync(npmLock, 'utf8') !== originalLock) {
    throw new Error('The drift check modified the consumer workspace')
  }
  cli(['sync'])
  const vendored = join(working, '.agents', 'skills', skill, 'SKILL.md')
  const lock = readFileSync(skillsLock, 'utf8')
  const entry = JSON.parse(lock).skills[skill]
  if (readFileSync(vendored, 'utf8').replaceAll('\r\n', '\n') !== document ||
    entry?.source !== source || entry.ref !== 'v7.0.0' || entry.commit !== commit) {
    throw new Error('Synced skill content or provenance did not match the fixture')
  }
  cli(['check'])
  if (readFileSync(skillsLock, 'utf8') !== lock || readFileSync(npmLock, 'utf8') !== originalLock) {
    throw new Error('The check and sync cycle changed a lockfile unexpectedly')
  }
  process.stdout.write(`Verified ${spec} via npx in a clean npm workspace (version, check, sync, check)\n`)
}
finally {
  rmSync(temporary, { recursive: true, force: true })
}
