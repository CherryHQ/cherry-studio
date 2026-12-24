import { release } from 'node:os'

import type { SandboxHostSupport } from '../../types.js'

const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux'])

/** Checks whether the current OS and runtime satisfy MXC host requirements without throwing. */
export function checkHostSupport(): SandboxHostSupport {
  const platform = process.platform
  const osRelease = release()
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return {
      supported: false,
      platform,
      osRelease,
      code: 'UNSUPPORTED_PLATFORM',
      reason: 'This MXC adapter supports macOS, Windows and Linux'
    }
  }
  if (platform === 'win32') {
    const build = Number(osRelease.split('.')[2])
    if (!Number.isFinite(build) || build < 22631) {
      return {
        supported: false,
        platform,
        osRelease,
        code: 'UNSUPPORTED_OS_VERSION',
        reason: 'This adapter requires Windows 11 23H2 or newer; MXC officially supports 24H2+'
      }
    }
    const [major, minor] = process.versions.node.split('.').map(Number)
    if (!((major === 24 && minor >= 21) || (major === 26 && minor >= 8) || major > 26)) {
      return {
        supported: false,
        platform,
        osRelease,
        code: 'UNSUPPORTED_NODE_VERSION',
        reason: 'MXC Windows stdio requires Node 24.21+ (24.x) or 26.8+'
      }
    }
    const limitations =
      build < 26100 ? ['Windows 11 23H2 is below the MXC supported floor (24H2); this host is experimental.'] : []
    return { supported: true, platform, osRelease, limitations }
  }
  return { supported: true, platform, osRelease, limitations: [] }
}
