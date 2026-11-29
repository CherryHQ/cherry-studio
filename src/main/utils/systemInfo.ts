import os from 'os'

import { app } from 'electron'
import macosRelease from 'macos-release'
import { v4 as uuidv4, validate as isUuid } from 'uuid'

import { application } from '@application'

/**
 * System information interface
 */
export interface SystemInfo {
  platform: NodeJS.Platform
  arch: string
  osRelease: string
  appVersion: string
  osString: string
  archString: string
}

/**
 * Get basic system constants for quick access
 * @returns {Object} Basic system constants
 */
export function getSystemConstants() {
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    appVersion: app.getVersion()
  }
}

/**
 * Get system information
 * @returns {SystemInfo} Complete system information object
 */
export function getSystemInfo(): SystemInfo {
  const platform = process.platform
  const arch = process.arch
  const osRelease = os.release()
  const appVersion = app.getVersion()

  let osString = ''

  switch (platform) {
    case 'win32': {
      // Get Windows version (Win7 = 6.1, Win8 = 6.2, Win8.1 = 6.3, Win10/11 = 10.0.*)
      const parts = osRelease.split('.')
      const major = parseInt(parts[0], 10)
      const minor = parseInt(parts[1], 10)
      const buildNumber = parseInt(parts[2], 10)
      if (major < 6 || (major === 6 && minor <= 1)) {
        osString = 'Windows 7'
      } else if (major === 6 && minor === 2) {
        osString = 'Windows 8'
      } else if (major === 6 && minor === 3) {
        osString = 'Windows 8.1'
      } else {
        osString = buildNumber >= 22000 ? 'Windows 11' : 'Windows 10'
      }
      break
    }
    case 'darwin': {
      // macOS version handling using macos-release for better accuracy
      try {
        const macVersionInfo = macosRelease()
        const versionString = macVersionInfo.version.replace(/\./g, '_') // 15.0.0 -> 15_0_0
        osString = arch === 'arm64' ? `Mac OS X ${versionString}` : `Intel Mac OS X ${versionString}` // Mac OS X 15_0_0
      } catch (error) {
        // Fallback to original logic if macos-release fails
        const macVersion = osRelease.split('.').slice(0, 2).join('_')
        osString = arch === 'arm64' ? `Mac OS X ${macVersion}` : `Intel Mac OS X ${macVersion}`
      }
      break
    }
    case 'linux': {
      osString = `Linux ${arch}`
      break
    }
    default: {
      osString = `${platform} ${arch}`
    }
  }

  const archString = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'arm64' : arch

  return {
    platform,
    arch,
    osRelease,
    appVersion,
    osString,
    archString
  }
}

/**
 * Generate User-Agent string based on user system data
 * @returns {string} Dynamically generated User-Agent string
 */
export function generateUserAgent(): string {
  const systemInfo = getSystemInfo()

  return `Mozilla/5.0 (${systemInfo.osString}; ${systemInfo.archString}) AppleWebKit/537.36 (KHTML, like Gecko) CherryStudio/${systemInfo.appVersion} Chrome/124.0.0.0 Safari/537.36`
}

/**
 * Get or generate a unique client ID
 * @returns {string} Client ID
 */
export function getClientId(): string {
  const preferenceService = application.get('PreferenceService')
  let clientId = preferenceService.get('app.user.id')

  if (!isUuid(clientId)) {
    clientId = uuidv4()
    void preferenceService.set('app.user.id', clientId)
  }

  return clientId
}
