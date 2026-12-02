import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { SupportedPlatform } from '../types'

export interface LaunchResult {
  started: boolean
  pid: number | null
  detail?: string
}

export function quitRunningApp(platform: SupportedPlatform): void {
  try {
    if (platform === 'darwin') {
      execFileSync('osascript', ['-e', 'tell application "Cherry Studio" to quit'], { stdio: 'ignore' })
    } else if (platform === 'win32') {
      execFileSync('taskkill', ['/IM', 'Cherry Studio.exe'], { stdio: 'ignore' })
    } else {
      execFileSync('pkill', ['-f', 'Cherry Studio'], { stdio: 'ignore' })
    }
  } catch {
    // Not running is the normal case.
  }
}

export function launchApp(platform: SupportedPlatform, env: NodeJS.ProcessEnv = process.env): LaunchResult {
  if (platform === 'darwin') {
    try {
      execFileSync('open', ['-a', 'Cherry Studio'], { stdio: 'ignore' })
      return { started: true, pid: null }
    } catch (error) {
      return { started: false, pid: null, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  const executable = findExecutable(platform, env)
  if (!executable) return { started: false, pid: null, detail: 'Cherry Studio executable not found' }
  const child = spawn(executable, [], { detached: true, stdio: 'ignore' })
  child.unref()
  return { started: true, pid: child.pid ?? null }
}

function findExecutable(platform: SupportedPlatform, env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = []
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'Programs', 'Cherry Studio', 'Cherry Studio.exe'))
    if (env.ProgramFiles) candidates.push(join(env.ProgramFiles, 'Cherry Studio', 'Cherry Studio.exe'))
  } else {
    candidates.push('/opt/Cherry Studio/cherry-studio', '/usr/bin/cherrystudio', '/usr/local/bin/cherrystudio')
    try {
      const which = execFileSync('which', ['cherrystudio'], { encoding: 'utf8' }).trim()
      if (which) candidates.push(which)
    } catch {
      // Ignore; fall through to the fixed paths.
    }
  }
  return candidates.find((path) => existsSync(path)) ?? null
}

export function detectRunning(platform: SupportedPlatform): boolean {
  try {
    if (platform === 'darwin') {
      execFileSync('pgrep', ['-f', 'Cherry Studio.app/Contents/MacOS'], { stdio: 'ignore' })
      return true
    }
    if (platform === 'win32') {
      const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Cherry Studio.exe'], { encoding: 'utf8' })
      return output.includes('Cherry Studio.exe')
    }
    execFileSync('pgrep', ['-f', 'cherry-studio|Cherry Studio'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export function isAlive(platform: SupportedPlatform, pid: number | null): boolean {
  if (platform === 'darwin') {
    try {
      execFileSync('pgrep', ['-f', 'Cherry Studio.app/Contents/MacOS'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
  if (pid === null) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function verifyBoot(
  platform: SupportedPlatform,
  options: { seconds: number; logCheck: () => boolean }
): Promise<{ ok: boolean; detail: string }> {
  quitRunningApp(platform)
  await sleep(1500)
  const launch = launchApp(platform)
  if (!launch.started) return { ok: false, detail: launch.detail ?? 'Launch failed' }

  const deadline = Date.now() + options.seconds * 1000
  while (Date.now() < deadline) {
    await sleep(1000)
    if (!isAlive(platform, launch.pid)) return { ok: false, detail: 'The process exited during startup' }
  }
  if (options.logCheck()) return { ok: false, detail: 'New fatal log entries appeared during startup' }
  return { ok: true, detail: 'The app stayed alive and logged no new fatal error' }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
