import fs from 'node:fs/promises'
import path from 'node:path'

import type { DeepSeekHarnessPlugin, DeepSeekHarnessPluginInventory } from '@shared/ipc/schemas/deepSeekHarness'

/** The profile Code Mate boots (`dsh --profile acp`). */
export const CODE_MATE_PROFILE = 'acp'

// DSH Desktop and Web install from their plugin panels; prefer them when several profiles list a package.
const PREFERRED_SOURCES = ['desktop', 'web']

interface ProfilePlugins {
  profile: string
  dir: string
  plugins: DeepSeekHarnessPlugin[]
}

/**
 * Reads the active plugin layers of one profile: dependencies that `dsh plugin` reconciled into
 * `dsh.profile.bundles`. Plain library dependencies are not plugins and are skipped.
 */
async function readProfilePlugins(profilesDir: string, profile: string): Promise<ProfilePlugins | undefined> {
  const dir = path.join(profilesDir, profile)
  let manifest: unknown
  try {
    manifest = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
  if (!manifest || typeof manifest !== 'object') return undefined
  const { dependencies, dsh } = manifest as {
    dependencies?: Record<string, unknown>
    dsh?: { profile?: { bundles?: unknown } }
  }
  const bundles = Array.isArray(dsh?.profile?.bundles) ? new Set(dsh.profile.bundles) : new Set()
  const plugins = Object.entries(dependencies ?? {}).flatMap(([name, spec]) =>
    typeof spec === 'string' && bundles.has(name) ? [{ name, spec, profile }] : []
  )
  return { profile, dir, plugins }
}

async function readAllProfiles(dshHome: string): Promise<ProfilePlugins[]> {
  const profilesDir = path.join(dshHome, 'profiles')
  let entries: string[]
  try {
    entries = (await fs.readdir(profilesDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => entry.name)
  } catch {
    return []
  }
  const rank = (name: string) => {
    const index = PREFERRED_SOURCES.indexOf(name)
    return index < 0 ? PREFERRED_SOURCES.length : index
  }
  entries.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  const profiles = await Promise.all(entries.map((profile) => readProfilePlugins(profilesDir, profile)))
  return profiles.filter((profile) => profile !== undefined)
}

/** Lists Code Mate's plugins and the plugins other profiles of the same DSH home could contribute. */
export async function readDeepSeekHarnessPluginInventory(dshHome: string): Promise<DeepSeekHarnessPluginInventory> {
  const profiles = await readAllProfiles(dshHome)
  const installed = profiles.find(({ profile }) => profile === CODE_MATE_PROFILE)?.plugins ?? []
  const seen = new Set(installed.map(({ name }) => name))
  const available: DeepSeekHarnessPlugin[] = []
  for (const { profile, plugins } of profiles) {
    if (profile === CODE_MATE_PROFILE) continue
    for (const plugin of plugins) {
      if (seen.has(plugin.name)) continue
      seen.add(plugin.name)
      available.push(plugin)
    }
  }
  return { installed, available }
}

/**
 * Turns a dependency recorded in a source profile into a `pnpm add` argument for the Code Mate profile.
 * pnpm records local packages relative to the source profile, so those are made absolute.
 */
export function toPluginInstallSpec(plugin: DeepSeekHarnessPlugin, dshHome: string): string {
  const local = /^(file:|link:)(.*)$/.exec(plugin.spec)
  if (local) {
    const [, protocol, target] = local
    return `${protocol}${path.resolve(path.join(dshHome, 'profiles', plugin.profile), target)}`
  }
  // Git and tarball specs carry their own package name; registry versions, ranges, tags and aliases need it.
  if (/^(?:git\+|git:|github:|gitlab:|bitbucket:|https?:)/.test(plugin.spec)) return plugin.spec
  return `${plugin.name}@${plugin.spec}`
}
