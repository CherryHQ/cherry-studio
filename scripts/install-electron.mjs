#!/usr/bin/env node
/**
 * Downloads the Cherry Electron fork archive configured in `electron-builder.yml`
 * (`electronDownload.mirror` + `customDir`) into `node_modules/electron`, clearing
 * any stale upstream binary with matching semver before delegating to `install-electron`.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { parse as parseYaml } from 'yaml'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..')
const CUSTOM_DIR_MARKER_FILE = '.cherry-electron-custom-dir'

export function isDirectExecution(metaUrl, entryPath = process.argv[1]) {
  if (!entryPath) return false
  return pathToFileURL(path.resolve(entryPath)).href === metaUrl
}

export function readElectronDownloadConfig(repoRoot = DEFAULT_REPO_ROOT) {
  const builderPath = path.join(repoRoot, 'electron-builder.yml')
  const parsed = parseYaml(readFileSync(builderPath, 'utf8')) ?? {}
  const cfg = parsed.electronDownload ?? {}
  const mirror = typeof cfg.mirror === 'string' && cfg.mirror.trim() ? cfg.mirror.trim() : undefined
  const customDir = typeof cfg.customDir === 'string' && cfg.customDir.trim() ? cfg.customDir.trim() : undefined
  if (!mirror) {
    throw new Error('electron-builder.yml is missing electronDownload.mirror')
  }
  return {
    mirror: mirror.endsWith('/') ? mirror : `${mirror}/`,
    customDir
  }
}

export function buildInstallElectronEnv(baseEnv, config) {
  const nextEnv = { ...baseEnv }
  const hasExplicitMirror =
    typeof nextEnv.ELECTRON_MIRROR === 'string' &&
    nextEnv.ELECTRON_MIRROR.trim().length > 0 &&
    typeof nextEnv.ELECTRON_CUSTOM_DIR === 'string' &&
    nextEnv.ELECTRON_CUSTOM_DIR.trim().length > 0

  if (!hasExplicitMirror) {
    // Strip npm_config_* overrides unless the caller explicitly overrode both mirror and customDir.
    for (const key of [
      'npm_config_electron_mirror',
      'NPM_CONFIG_ELECTRON_MIRROR',
      'npm_config_electron_custom_dir',
      'NPM_CONFIG_ELECTRON_CUSTOM_DIR',
      'npm_config_electron_custom_filename',
      'NPM_CONFIG_ELECTRON_CUSTOM_FILENAME'
    ]) {
      delete nextEnv[key]
    }
    nextEnv.ELECTRON_MIRROR = config.mirror
    if (config.customDir) {
      nextEnv.ELECTRON_CUSTOM_DIR = config.customDir
    } else {
      delete nextEnv.ELECTRON_CUSTOM_DIR
    }
  }

  // `node_modules/electron/install.js` checks only lowercase `electron_use_remote_checksums`.
  nextEnv.electron_use_remote_checksums = nextEnv.electron_use_remote_checksums || '1'
  return nextEnv
}

export function syncElectronDistMarker(electronPkgDir, expectedCustomDir) {
  const distDir = path.join(electronPkgDir, 'dist')
  const pathTxt = path.join(electronPkgDir, 'path.txt')
  const markerPath = path.join(electronPkgDir, CUSTOM_DIR_MARKER_FILE)
  const expected = expectedCustomDir ?? ''
  const current = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : undefined

  if (current === expected) {
    return { cleared: false, markerPath }
  }

  if (existsSync(distDir) || existsSync(pathTxt) || existsSync(markerPath)) {
    rmSync(distDir, { recursive: true, force: true })
    rmSync(pathTxt, { force: true })
    rmSync(markerPath, { force: true })
    return { cleared: true, markerPath }
  }

  return { cleared: false, markerPath }
}

export function writeElectronDistMarker(markerPath, expectedCustomDir) {
  mkdirSync(path.dirname(markerPath), { recursive: true })
  writeFileSync(markerPath, `${expectedCustomDir ?? ''}\n`, 'utf8')
}

export function main(repoRoot = DEFAULT_REPO_ROOT, baseEnv = process.env) {
  const config = readElectronDownloadConfig(repoRoot)
  const electronPkgDir = path.join(repoRoot, 'node_modules', 'electron')
  const installScript = path.join(electronPkgDir, 'install.js')
  if (!existsSync(installScript)) {
    throw new Error(`Electron package install script not found at ${installScript}; run pnpm install first.`)
  }

  const env = buildInstallElectronEnv(baseEnv, config)
  const effectiveCustomDir = env.ELECTRON_CUSTOM_DIR
  const { markerPath } = syncElectronDistMarker(electronPkgDir, effectiveCustomDir)

  const result = spawnSync(process.execPath, [installScript], {
    cwd: repoRoot,
    env,
    stdio: 'inherit'
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }

  writeElectronDistMarker(markerPath, effectiveCustomDir)
}

if (isDirectExecution(import.meta.url)) {
  main()
}
