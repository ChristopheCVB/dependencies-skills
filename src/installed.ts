import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { parse } from 'yaml'
import { isRecord } from './config.js'

export function locateNodeModule(projectPath: string, dependency: string): string | undefined {
  for (let directory = projectPath; ; directory = dirname(directory)) {
    const path = join(directory, 'node_modules', dependency)
    if (existsSync(join(path, 'package.json'))) return path
    if (dirname(directory) === directory) return
  }
}

function skillName(file: string): string | undefined {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return
  const content = readFileSync(file, 'utf8')
  const frontmatter = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?[\s\S]*$/)?.[1]
  if (!frontmatter) return
  let data: unknown
  try {
    data = parse(frontmatter)
  } catch {
    return
  }
  if (!isRecord(data) || typeof data.name !== 'string' || typeof data.description !== 'string')
    return
  const cleanMetadata = (value: string) =>
    stripVTControlCharacters(value)
      // oxlint-disable-next-line no-control-regex -- Match Vercel Skills metadata sanitization.
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
  const name = cleanMetadata(data.name)
  if (!name || !cleanMetadata(data.description)) return

  const internal = isRecord(data.metadata) ? data.metadata.internal : undefined
  if (
    (internal === true || internal === 'true' || internal === '1') &&
    !['true', '1'].includes(process.env.INSTALL_INTERNAL_SKILLS ?? '')
  )
    return

  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 255) || 'unnamed-skill'
  )
}

export function findBundledSkill(packagePath: string, name: string): string | undefined {
  const rootName = skillName(join(packagePath, 'SKILL.md'))
  if (rootName) return rootName === name ? 'SKILL.md' : undefined

  for (const directory of ['skills', 'dist/skills']) {
    const path = join(packagePath, directory)
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) continue
    for (const entry of readdirSync(path).sort()) {
      const file = join(entry, 'SKILL.md')
      const childPath = join(path, entry)
      if (
        statSync(childPath, { throwIfNoEntry: false })?.isDirectory() &&
        skillName(join(path, file)) === name
      )
        return `${directory}/${entry}/SKILL.md`
    }
  }
}
