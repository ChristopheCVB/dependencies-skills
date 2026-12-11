import spawn from 'cross-spawn'
import { inject } from 'vitest'

export function runFixtureCommand(cwd: string, bin: string, args: string[], env: NodeJS.ProcessEnv) {
  const executable = process.platform === 'win32' && ['npm', 'npx', 'pnpm'].includes(bin) ? `${bin}.cmd` : bin
  const cache = env.npm_config_cache
  // An inherited NPM_CONFIG_CACHE can otherwise win over the fixture variable on Windows.
  const commandArgs = cache && ['npm', 'npx'].includes(bin) ? ['--cache', cache, ...args] : args
  const { status, stdout, stderr, error } = spawn.sync(executable, commandArgs, { cwd, env, encoding: 'utf8' })
  if (error) throw error
  return { status, output: stdout + stderr, stdout }
}

export function runPackedCli(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  return runFixtureCommand(cwd, 'npx', [
    '--yes', '--prefer-offline', '--package', inject('tarball'), '--', 'dependencies-skills', ...args,
  ], env)
}
