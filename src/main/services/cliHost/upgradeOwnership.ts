import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import readCmdShim from 'read-cmd-shim'

import { isOutsidePath } from '@main/utils/file'

import { ownsNpmExecutable } from './uninstall'

const MAX_SHIM_BYTES = 8192

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function resolvePackageBinRealpaths(root: string, packageName: string): Promise<Set<string>> {
  const directory = path.join(root, packageName)
  const metadata = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'))
  if (metadata.name !== packageName) return new Set()
  const bins = typeof metadata.bin === 'string' ? [metadata.bin] : Object.values(metadata.bin ?? {})
  const targets = new Set<string>()
  for (const bin of bins) {
    if (typeof bin !== 'string') continue
    const target = path.resolve(directory, bin)
    if (isOutsidePath(path.relative(directory, target))) continue
    const real = await fs.realpath(target).catch(() => undefined)
    if (real) targets.add(process.platform === 'win32' ? real.toLowerCase() : real)
  }
  return targets
}

export async function ownsPnpmExecutable(root: string, packageName: string, executable: string): Promise<boolean> {
  if (await ownsNpmExecutable(root, packageName, executable)) return true
  if (process.platform === 'win32') return false
  try {
    const stat = await fs.lstat(executable)
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SHIM_BYTES) return false
    const script = await fs.readFile(executable, 'utf8')
    if (!script.startsWith('#!')) return false
    const binRealpaths = await resolvePackageBinRealpaths(root, packageName)
    if (binRealpaths.size === 0) return false
    const basedir = path.dirname(executable)
    const tokenPattern = /["']?((?:\$\{?basedir\}?|\/)[^"'`\s;|&<>()]+)["']?/g
    for (const match of script.matchAll(tokenPattern)) {
      const raw = match[1]
      if (!raw.includes('basedir') && !raw.includes('node_modules')) continue
      const expanded = raw.replace(/\$\{?basedir\}?/g, basedir)
      const resolved = await fs.realpath(path.resolve(expanded)).catch(() => undefined)
      if (resolved && binRealpaths.has(resolved)) return true
    }
    return false
  } catch {
    return false
  }
}

export async function findSiblingNpmPrefix(
  executable: string,
  packageName: string
): Promise<{ npmCommand: string; globalRoot: string } | undefined> {
  try {
    const shimTarget: string | undefined = /\.(cmd|ps1)$/i.test(executable)
      ? await readCmdShim(executable).catch(() => undefined)
      : undefined
    const resolved = await fs.realpath(
      shimTarget ? path.resolve(path.dirname(executable), shimTarget.replace(/\\/g, path.sep)) : executable
    )
    let current = path.dirname(resolved)
    while (true) {
      if (path.basename(current) === 'node_modules' && (await ownsNpmExecutable(current, packageName, executable))) {
        const parent = path.dirname(current)
        const npmCommand =
          process.platform === 'win32'
            ? path.join(parent, 'npm.cmd')
            : path.basename(parent) === 'lib'
              ? path.join(path.dirname(parent), 'bin', 'npm')
              : undefined
        if (npmCommand) {
          const stat = await fs.stat(npmCommand).catch(() => undefined)
          if (stat?.isFile()) {
            await fs.access(npmCommand, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
            return { npmCommand, globalRoot: current }
          }
        }
      }
      const next = path.dirname(current)
      if (samePath(next, current)) break
      current = next
    }
    return undefined
  } catch {
    return undefined
  }
}

export function resolveBunGlobalRoot(env: Readonly<Record<string, string>>, homeDir: string): string {
  const bunInstall = env.BUN_INSTALL?.trim() || path.join(homeDir, '.bun')
  return path.join(bunInstall, 'install', 'global', 'node_modules')
}

export async function detectHomebrewUpgradeCommand(executable: string): Promise<string | undefined> {
  const real = await fs.realpath(executable).catch(() => undefined)
  if (!real) return undefined
  const normalized = real.replace(/\\/g, '/')
  const caskMatch = normalized.match(
    /(?:^|\/)(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/Caskroom\/([a-zA-Z0-9][a-zA-Z0-9@._+-]*)\//i
  )
  if (caskMatch) return `brew upgrade --cask ${caskMatch[1]}`
  const cellarMatch = normalized.match(
    /(?:^|\/)(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/Cellar\/([a-zA-Z0-9][a-zA-Z0-9@._+-]*)\//i
  )
  if (cellarMatch) return `brew upgrade ${cellarMatch[1]}`
  return undefined
}
