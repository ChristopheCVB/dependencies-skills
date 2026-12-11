import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'

const repository = fileURLToPath(new URL('../', import.meta.url))
const temporary = mkdtempSync(join(tmpdir(), 'dependencies-skills-test-'))
const cli = join(repository, 'dist/index.js')
const node = process.execPath

beforeAll(() => {
  execFileSync(node, [join(repository, 'node_modules/typescript/bin/tsc'), '-p', repository])
})
afterAll(() => rmSync(temporary, { recursive: true, force: true }))

it('reports read-only drift for the root registry dependency', () => {
  const root = join(temporary, 'consumer')
  const installed = join(root, 'node_modules/example-ui')
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"name":"example-ui","version":"1.0.0"}')
  writeFileSync(join(root, 'package.json'), '{"name":"consumer","dependencies":{"example-ui":"^1.0.0"}}')
  writeFileSync(join(root, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      example-ui:
        specifier: ^1.0.0
        version: 1.0.0
packages:
  example-ui@1.0.0:
    resolution: {integrity: sha512-test}
snapshots:
  example-ui@1.0.0: {}
`)
  writeFileSync(join(root, 'dependencies-skills.json'), JSON.stringify({
    projects: ['.'],
    mappings: [{ dependency: 'example-ui', name: 'ui-guide', source: 'example/ui' }],
  }))
  const upstream = join(temporary, 'upstream')
  mkdirSync(upstream)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: upstream })
  git('init', '-q')
  mkdirSync(join(upstream, 'skills/ui-guide'), { recursive: true })
  writeFileSync(join(upstream, 'skills/ui-guide/SKILL.md'), '---\nname: ui-guide\ndescription: Example UI guide\n---\n\nRead me.\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add skill')
  git('tag', 'v1.0.0')
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${upstream}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/example/ui.git',
  }
  const check = () => spawnSync(node, [cli, 'check'], { cwd: root, env, encoding: 'utf8' })
  const drift = check()
  expect(drift.stdout + drift.stderr).toMatch(/ui-guide.*out of sync/)
  expect(drift.status).toBe(1)
  expect(existsSync(join(root, '.agents'))).toBe(false)
  expect(existsSync(join(root, 'skills-lock.json'))).toBe(false)
})
