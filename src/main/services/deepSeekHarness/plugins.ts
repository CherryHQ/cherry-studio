import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { DeepSeekHarnessPlugin, DeepSeekHarnessPluginInventory } from '@shared/ipc/schemas/deepSeekHarness'

/** The profile Code Mate boots by default (`dsh --profile acp`). */
export const CODE_MATE_PROFILE = 'acp'

// DSH Desktop and Web install from their plugin panels; prefer them when several profiles list a package.
const PREFERRED_SOURCES = ['desktop', 'web']

// Same classification and redaction DSH's plugin manager applies when it re-adds a recorded dependency.
const NON_REGISTRY_SPEC = /^(?!(?:npm|jsr|workspace|catalog):)[a-z][a-z0-9+.-]*:|^[^@/:\s]+@[^:/\s]+:/i
const URL_USER_INFO = /^((?:git\+)?https?:\/\/)[^/]*@/i

/** A plugin as recorded on disk. Its spec may carry URL credentials, so it never leaves main. */
export interface DeepSeekHarnessPluginSource {
  name: string
  spec: string
  profile: string
  /** Profile directory, the anchor for relative local specs and installed package metadata. */
  dir: string
}

interface ProfilePlugins {
  profile: string
  /** Every dependency the profile declares, whether or not DSH activated it as a bundle. */
  declared: Set<string>
  /** Dependencies that `dsh plugin` reconciled into `dsh.profile.bundles`. */
  plugins: DeepSeekHarnessPluginSource[]
}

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
  const entries = Object.entries(dependencies ?? {})
  const plugins = entries.flatMap(([name, spec]) =>
    typeof spec === 'string' && bundles.has(name) ? [{ name, spec, profile, dir }] : []
  )
  return { profile, declared: new Set(entries.map(([name]) => name)), plugins }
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

/**
 * Lists Code Mate's active plugins and the active plugins of other profiles that `acp` does not declare.
 * A package `acp` declares but has not activated is never offered, because re-adding it would not activate it.
 */
export async function readDeepSeekHarnessPluginSources(
  dshHome: string
): Promise<{ installed: DeepSeekHarnessPluginSource[]; available: DeepSeekHarnessPluginSource[] }> {
  const profiles = await readAllProfiles(dshHome)
  const codeMate = profiles.find(({ profile }) => profile === CODE_MATE_PROFILE)
  const seen = new Set(codeMate?.declared)
  const available: DeepSeekHarnessPluginSource[] = []
  for (const { profile, plugins } of profiles) {
    if (profile === CODE_MATE_PROFILE) continue
    for (const plugin of plugins) {
      if (seen.has(plugin.name)) continue
      seen.add(plugin.name)
      available.push(plugin)
    }
  }
  return { installed: codeMate?.plugins ?? [], available }
}

function toDisplayPlugin({ name, spec, profile }: DeepSeekHarnessPluginSource): DeepSeekHarnessPlugin {
  return { name, spec: spec.replace(URL_USER_INFO, '$1'), profile }
}

/** The renderer-safe inventory: specs carry no URL user information. */
export async function readDeepSeekHarnessPluginInventory(dshHome: string): Promise<DeepSeekHarnessPluginInventory> {
  const { installed, available } = await readDeepSeekHarnessPluginSources(dshHome)
  return { installed: installed.map(toDisplayPlugin), available: available.map(toDisplayPlugin) }
}

async function readInstalledPackageName(plugin: DeepSeekHarnessPluginSource): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(plugin.dir, 'node_modules', plugin.name, 'package.json'), 'utf8')
    ) as { name?: unknown }
    return typeof manifest.name === 'string' ? manifest.name : undefined
  } catch {
    return undefined
  }
}

/**
 * Turns a recorded dependency into the `pnpm add` argument that re-adds it under the same key, following
 * DSH's own rule: local paths resolve against the source profile, URL user information is dropped, and a key
 * that differs from the installed package name stays as an alias.
 */
export async function toPluginInstallSpec(plugin: DeepSeekHarnessPluginSource): Promise<string> {
  const local = /^(file|link):(.*)$/s.exec(plugin.spec)
  let spec: string
  if (local) {
    const target = local[2].replace(/^~(?=$|[\\/])/, () => os.homedir())
    spec = `${local[1]}:${path.resolve(plugin.dir, target)}`
  } else if (NON_REGISTRY_SPEC.test(plugin.spec)) {
    spec = plugin.spec.replace(URL_USER_INFO, '$1')
  } else {
    return `${plugin.name}@${plugin.spec}`
  }
  return (await readInstalledPackageName(plugin)) === plugin.name ? spec : `${plugin.name}@${spec}`
}
