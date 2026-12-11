import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { createYarnClassicAdapter } from './yarn-classic.js'
import { createYarn4Adapter } from './yarn4.js'

export function createYarnAdapter(root: string, path: string, manifest: Record<string, unknown>) {
  const content = readFileSync(path, 'utf8')
  const format = /^# yarn lockfile v(\d+)\r?$/m.exec(content)?.[1]
  const declared =
    typeof manifest.packageManager === 'string'
      ? /^yarn@(\d+)\./.exec(manifest.packageManager)?.[1]
      : undefined
  if (declared !== undefined && declared !== '1' && declared !== '4') {
    throw new Error(`Unsupported Yarn version ${declared}. Expected Yarn Classic or Yarn 4.`)
  }
  if (
    (format !== undefined && format !== '1') ||
    (format === '1' && declared === '4') ||
    (format === undefined && declared === '1')
  ) {
    throw new Error(
      'Yarn lockfile format does not match the supported Yarn version. Use a Yarn Classic v1 or Yarn 4 lockfile.',
    )
  }
  return format === '1'
    ? createYarnClassicAdapter(root, content)
    : createYarn4Adapter(root, parse(content), manifest)
}
