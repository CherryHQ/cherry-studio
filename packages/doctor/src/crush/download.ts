import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

export const CRUSH_VERSION = '0.104.0'
const CRUSH_RELEASE_BASE = `https://github.com/charmbracelet/crush/releases/download/v${CRUSH_VERSION}/`

export interface CrushAsset {
  file: string
  sha256: string
}

export const CRUSH_ASSETS: Record<string, CrushAsset> = {
  'darwin-arm64': {
    file: 'crush_0.104.0_Darwin_arm64.tar.gz',
    sha256: '3cd1ce44e26755159c5873bcc684b5011c55c55fc1e14dece6a752d0265a9b24'
  },
  'darwin-x64': {
    file: 'crush_0.104.0_Darwin_x86_64.tar.gz',
    sha256: 'a4f7f3897ceb505c464d9526a38b52b4c30abd0973843479d261d72c525e17d9'
  },
  'linux-arm64': {
    file: 'crush_0.104.0_Linux_arm64.tar.gz',
    sha256: 'f89ae37cb2dd525692c324f8c6010ff19e1fd11eddf9a0228677e0270b5cdbc0'
  },
  'linux-x64': {
    file: 'crush_0.104.0_Linux_x86_64.tar.gz',
    sha256: 'e18659eaa503183c8e9bb30931c493d0384dd28a0b18c644e38313507bc2a405'
  },
  'win32-arm64': {
    file: 'crush_0.104.0_Windows_arm64.zip',
    sha256: '2bf62a485ed9109df76d9760971383ef2cbb7d2040da6b767ea417031e2bdca3'
  },
  'win32-x64': {
    file: 'crush_0.104.0_Windows_x86_64.zip',
    sha256: '2a306e2b0c7ab24ef1a59efc9b53f79e95d0a97a97c0e5244ac164eedc620e9e'
  }
}

export interface DownloadCrushOptions {
  /** Session-scoped directory; the extracted binary lives under `<targetDir>/<version>-<target>/`. */
  targetDir: string
  platform?: NodeJS.Platform
  arch?: string
  asset?: CrushAsset
  baseUrl?: string
  log?: (message: string) => void
}

export function crushTarget(platform: NodeJS.Platform, arch: string): string {
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    throw new Error(`Unsupported platform: ${platform}`)
  }
  if (arch !== 'arm64' && arch !== 'x64') throw new Error(`Unsupported architecture: ${arch}`)
  return `${platform}-${arch}`
}

function binaryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'crush.exe' : 'crush'
}

function findFile(root: string, name: string): string | null {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isFile() && entry.name === name) return full
    if (entry.isDirectory()) {
      const nested = findFile(full, name)
      if (nested) return nested
    }
  }
  return null
}

/**
 * Download the pinned Crush release into the session directory, verify the
 * archive checksum, and return the extracted binary. A verified binary from an
 * earlier attempt in the same session is reused.
 */
export async function downloadCrush(options: DownloadCrushOptions): Promise<string> {
  const platform = options.platform ?? process.platform
  const target = crushTarget(platform, options.arch ?? process.arch)
  const asset = options.asset ?? CRUSH_ASSETS[target]
  if (!asset) throw new Error(`No pinned Crush release for ${target}`)

  const directory = join(options.targetDir, `${CRUSH_VERSION}-${target}`)
  const binary = join(directory, binaryName(platform))
  const marker = join(directory, '.sha256')
  if (existsSync(binary) && existsSync(marker) && readFileSync(marker, 'utf8').trim() === asset.sha256) {
    return binary
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const baseUrl = (options.baseUrl ?? process.env.CHERRY_DOCTOR_CRUSH_BASE_URL ?? CRUSH_RELEASE_BASE).replace(
    /\/?$/,
    '/'
  )
  options.log?.(`Downloading Crush ${CRUSH_VERSION} for ${target}...`)
  const response = await fetch(`${baseUrl}${asset.file}`)
  if (!response.ok) throw new Error(`Crush download failed: HTTP ${response.status}`)

  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== asset.sha256) throw new Error(`Crush checksum mismatch: expected ${asset.sha256}, got ${actual}`)

  const archive = join(directory, asset.file)
  writeFileSync(archive, bytes)
  const extractDir = join(directory, 'extract')
  rmSync(extractDir, { recursive: true, force: true })
  mkdirSync(extractDir, { recursive: true })
  try {
    // bsdtar (macOS, Windows) and tar (Linux) both accept these archives; the
    // zip fallback covers Linux only if someone points this at a Windows asset.
    execFileSync('tar', ['-xf', archive, '-C', extractDir], { stdio: 'ignore' })
  } catch (error) {
    if (!asset.file.endsWith('.zip')) throw error
    execFileSync('unzip', ['-q', archive, '-d', extractDir], { stdio: 'ignore' })
  }

  const extracted = findFile(extractDir, binaryName(platform))
  if (!extracted) throw new Error(`Crush archive did not contain ${binaryName(platform)}`)
  rmSync(binary, { force: true })
  copyFileSync(extracted, binary)
  chmodSync(binary, 0o755)
  writeFileSync(marker, `${asset.sha256}\n`)
  rmSync(archive, { force: true })
  rmSync(extractDir, { recursive: true, force: true })
  return binary
}
