import { existsSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { join, sep } from 'node:path'
import { readJsonObject } from '../config.js'
import { findBundledSkill } from '../installed.js'

interface Locator {
  name: string
  reference: string
}

interface PnpApi {
  setup(): void
  findPackageLocator(path: string): Locator | null
  getPackageInformation(
    locator: Locator,
  ): { packageDependencies: Map<string, string | [string, string] | null> } | null
  resolveToUnqualified(request: string, issuer: string): string | null
}

const [loader, project, dependency, name, packageName, version] = process.argv.slice(2)
const pnp = createRequire(import.meta.url)(loader) as PnpApi
// Yarn patches the built-in filesystem to read ZIP and virtual paths. Keep the
// patch and its module-resolution hooks local to this inspection subprocess.
pnp.setup()
syncBuiltinESMExports()

const issuer = project + sep
const workspace = pnp.findPackageLocator(issuer)
const reference =
  workspace && pnp.getPackageInformation(workspace)?.packageDependencies.get(dependency)
const path = reference ? pnp.resolveToUnqualified(dependency, issuer) : null
const manifestPath = path && join(path, 'package.json')
if (manifestPath && existsSync(manifestPath)) {
  const { name: installedName, version: installedVersion } = readJsonObject(manifestPath)
  const bundledSkill =
    installedName === packageName && installedVersion === version
      ? findBundledSkill(path, name)
      : undefined
  const locator = pnp.findPackageLocator(path)
  const reference = locator?.reference.startsWith('virtual:')
    ? locator.reference.slice(locator.reference.indexOf('#') + 1)
    : locator?.reference
  process.stdout.write(
    JSON.stringify({
      manifest: { name: installedName, version: installedVersion },
      bundledSkill,
      locator: locator && `${locator.name}@${reference}`,
    }),
  )
} else {
  process.stdout.write('null')
}
