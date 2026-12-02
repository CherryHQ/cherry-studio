import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import type { SupportedPlatform } from '../types'

export interface UserDataCandidate {
  path: string
  source: 'override' | 'portable' | 'boot-config' | 'default'
}

export interface ResolvedUserData {
  candidates: UserDataCandidate[]
  selected: UserDataCandidate | null
  bootConfigPath: string
}

export interface LocateOptions {
  platform: SupportedPlatform
  home?: string
  env?: NodeJS.ProcessEnv
  executable?: string
  override?: string
}

export function bootConfigPath(home = homedir()): string {
  return join(home, '.cherrystudio', 'boot-config.json')
}

export function defaultUserDataPath(options: LocateOptions): string {
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  switch (options.platform) {
    case 'darwin':
      return join(home, 'Library', 'Application Support', 'Cherry Studio')
    case 'win32':
      return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Cherry Studio')
    case 'linux':
      return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Cherry Studio')
  }
}

export function portableUserDataPath(env: NodeJS.ProcessEnv): string | null {
  const dir = env.PORTABLE_EXECUTABLE_DIR
  return dir ? join(dir, 'data') : null
}

export function normalizeExecutablePath(executable: string, platform: SupportedPlatform): string {
  const resolved = resolve(executable)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function readBootConfigUserDataPaths(file: string, platform: SupportedPlatform, executable?: string): string[] {
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const map = parsed['app.user_data_path']
    if (!map || typeof map !== 'object') return []
    const entries = map as Record<string, unknown>
    if (executable) {
      const wanted = normalizeExecutablePath(executable, platform)
      for (const [key, value] of Object.entries(entries)) {
        if (normalizeExecutablePath(key, platform) === wanted && typeof value === 'string') {
          return [value]
        }
      }
      return []
    }
    return Object.values(entries).filter((value): value is string => typeof value === 'string')
  } catch {
    return []
  }
}

export function locateUserData(options: LocateOptions): ResolvedUserData {
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const candidates: UserDataCandidate[] = []
  const add = (path: string | null | undefined, source: UserDataCandidate['source']) => {
    if (!path) return
    const resolved = resolve(path)
    if (!candidates.some((candidate) => candidate.path === resolved)) {
      candidates.push({ path: resolved, source })
    }
  }

  add(options.override, 'override')
  add(portableUserDataPath(env), 'portable')
  for (const path of readBootConfigUserDataPaths(bootConfigPath(home), options.platform, options.executable)) {
    add(path, 'boot-config')
  }
  add(defaultUserDataPath(options), 'default')

  const existing = candidates.find((candidate) => existsSync(candidate.path))
  return {
    candidates,
    selected: existing ?? candidates[0] ?? null,
    bootConfigPath: bootConfigPath(home)
  }
}

export function databasePath(userData: string): string {
  return join(userData, 'Data', 'cherrystudio.sqlite')
}

export function databaseCandidates(userData: string): string[] {
  return [databasePath(userData), join(userData, 'cherrystudio.sqlite')].filter((path) => existsSync(path))
}

export function logsPath(options: LocateOptions & { userData: string }): string {
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  if (options.platform === 'darwin') return join(home, 'Library', 'Logs', 'Cherry Studio')
  const base =
    options.platform === 'win32'
      ? env.APPDATA || join(home, 'AppData', 'Roaming')
      : env.XDG_CONFIG_HOME || join(home, '.config')
  return join(base, 'Cherry Studio', 'logs')
}

export function describeUserData(candidate: UserDataCandidate): string {
  return `${candidate.path} (${candidate.source})`
}

export function databaseSummary(path: string): string | null {
  if (!existsSync(path)) return null
  const stat = statSync(path)
  return `${basename(path)} ${(stat.size / 1024 / 1024).toFixed(1)} MB, modified ${new Date(stat.mtimeMs).toISOString()}`
}
