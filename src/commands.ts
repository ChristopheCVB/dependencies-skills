import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { defineCommand, renderUsage, runCommand, runMain } from 'citty'
import { readJsonObject } from './config.js'

type Mode = 'check' | 'sync'
type Run = (mode: Mode, configPath: string, managerOverride?: string) => Promise<number>

const commandArgs = {
  config: {
    type: 'string',
    description: 'Config relative to the project root or an absolute path',
    valueHint: 'path',
    default: 'dependencies-skills.json',
  },
  'package-manager': {
    type: 'string',
    description: 'Override package manager selection',
    valueHint: 'manager',
  },
} as const

const builtinArgs = {
  help: { type: 'boolean', alias: 'h', description: 'Show usage' },
  version: { type: 'boolean', alias: 'v', description: 'Show the installed version' },
} as const

export async function runCli(rawArgs: string[], root: string, run: Run) {
  function defineSkillsCommand(mode: Mode, description: string) {
    return defineCommand({
      meta: { name: mode, description },
      args: commandArgs,
      run: ({ args }) => {
        if (!args.config.trim()) throw new Error('Expected a nonempty --config path.')
        return run(mode, resolve(root, args.config), args['package-manager'])
      },
    })
  }

  const commands = {
    check: defineSkillsCommand('check', 'Report drift without changing the workspace'),
    sync: defineSkillsCommand('sync', 'Update mapped skills and skills-lock.json'),
  }
  const { version } = readJsonObject(fileURLToPath(new URL('../package.json', import.meta.url)))
  const meta = {
    name: 'dependencies-skills',
    description: 'Keep vendored skills aligned with the dependency lockfile',
    version: String(version),
  }
  const main = defineCommand({
    meta,
    args: { ...commandArgs, ...builtinArgs },
    subCommands: commands,
  })

  // Citty accepts unknown flags and overwrites duplicate values. Check the
  // public CLI's stricter option syntax before handing the arguments to Citty.
  const { positionals, tokens } = parseArgs({
    args: rawArgs,
    options: Object.fromEntries(
      Object.entries({ ...commandArgs, ...builtinArgs }).map(([name, arg]) => [
        name,
        'alias' in arg ? { type: arg.type, short: arg.alias } : { type: arg.type },
      ]),
    ),
    allowPositionals: true,
    tokens: true,
  })
  const options = tokens.flatMap(token => (token.kind === 'option' ? [token.name] : []))
  if (new Set(options).size !== options.length)
    throw new Error('Each option may be supplied once. Use --help for usage.')
  const [mode] = positionals
  if (positionals.length > 1 || (mode !== undefined && mode !== 'check' && mode !== 'sync')) {
    throw new Error('Expected check or sync. Use --help for usage.')
  }
  if (options.includes('help') || (!mode && !options.length)) {
    const usage = mode
      ? await renderUsage(
          { meta: commands[mode].meta, args: { ...commandArgs, help: builtinArgs.help } },
          { meta },
        )
      : await renderUsage(main)
    process.stdout.write(`${usage}\n`)
    return 0
  }
  if (!mode && options.length === 1 && options[0] === 'version') {
    await runMain({ meta }, { rawArgs: ['--version'] })
    return 0
  }
  if (!mode || options.includes('version'))
    throw new Error('Expected check or sync. Use --help for usage.')

  // Remove just the command token so options work on either side of it.
  const command = tokens.find(token => token.kind === 'positional')
  const { result } = await runCommand(commands[mode], {
    rawArgs: rawArgs.filter((_, index) => index !== command?.index),
  })
  return result === 1 ? 1 : 0
}
