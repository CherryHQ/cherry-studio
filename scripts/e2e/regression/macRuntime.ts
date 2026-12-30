import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { signAsync } from '@electron/osx-sign'

import { getRunPaths, isPathInside, type RunPaths } from './paths'

export function macRuntimeExecutable(paths: RunPaths): string {
  return join(paths.installed, 'signed-runtime', 'Electron.app', 'Contents', 'MacOS', 'Electron')
}

export function macNativeFixtureExecutable(runDirectory: string | undefined, fallback: string): string {
  if (runDirectory === undefined) return fallback
  if (!runDirectory.trim()) throw new Error('Configured macOS run directory is empty')
  const executable = macRuntimeExecutable(getRunPaths(runDirectory))
  if (!existsSync(executable)) throw new Error('Prepared macOS runtime is missing')
  return executable
}

function hostedKeychainPaths(paths: RunPaths) {
  if (
    process.platform !== 'darwin' ||
    process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
  ) {
    return undefined
  }
  if (!process.env.RUNNER_TEMP) throw new Error('RUNNER_TEMP is required for the macOS runtime Keychain')
  const temp = realpathSync(process.env.RUNNER_TEMP)
  const root = realpathSync(paths.root)
  const privateDirectory = realpathSync(paths.private)
  if (
    root === temp ||
    !isPathInside(temp, root) ||
    root === privateDirectory ||
    !isPathInside(root, privateDirectory)
  ) {
    throw new Error('The runtime Keychain requires a private directory below the hosted runner temporary directory')
  }
  return {
    keychain: join(privateDirectory, 'mac-runtime.keychain-db'),
    state: join(privateDirectory, 'mac-runtime-keychain.json')
  }
}

function runtimeSecurity(args: string[], environment?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync('/usr/bin/security', args, {
      encoding: 'utf8',
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000
    })
  } catch {
    // Command errors can embed the generated test Keychain password in their arguments.
    throw new Error(`macOS runtime Keychain command failed: ${args[0]}`)
  }
}

function keychainPaths(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

export function prepareHostedMacRuntimeKeychain(paths: RunPaths, environment: NodeJS.ProcessEnv): void {
  const owned = hostedKeychainPaths(paths)
  if (!owned) return
  const home = environment.HOME && realpathSync(environment.HOME)
  const profiles = realpathSync(paths.profiles)
  if (!home || home === profiles || !isPathInside(profiles, home)) {
    throw new Error('The macOS runtime Keychain requires an isolated profile home')
  }
  mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true })
  mkdirSync(join(home, 'Library', 'Preferences'), { recursive: true })

  const isNew = !existsSync(owned.state)
  if (isNew) {
    const [defaultKeychain] = keychainPaths(runtimeSecurity(['default-keychain', '-d', 'user']))
    const searchList = keychainPaths(runtimeSecurity(['list-keychains', '-d', 'user']))
    if (!defaultKeychain || defaultKeychain === owned.keychain || searchList.includes(owned.keychain)) {
      throw new Error('Cannot establish the original macOS runtime Keychain settings')
    }
    if (existsSync(owned.keychain)) throw new Error('The run-owned macOS Keychain already exists')
    writeFileSync(owned.state, JSON.stringify({ defaultKeychain, searchList }), { flag: 'wx', mode: 0o600 })
  } else if (!existsSync(owned.keychain)) {
    throw new Error('The run-owned macOS Keychain is missing')
  }

  try {
    if (isNew) {
      const password = randomBytes(32).toString('hex')
      runtimeSecurity(['create-keychain', '-p', password, owned.keychain], environment)
      runtimeSecurity(['set-keychain-settings', '-lut', '21600', owned.keychain], environment)
      runtimeSecurity(['unlock-keychain', '-p', password, owned.keychain], environment)
    }
    // macOS resolves the user Keychain settings in the launched app's home.
    runtimeSecurity(['list-keychains', '-d', 'user', '-s', owned.keychain], environment)
    runtimeSecurity(['default-keychain', '-d', 'user', '-s', owned.keychain], environment)
    const [selected] = keychainPaths(runtimeSecurity(['default-keychain', '-d', 'user'], environment))
    if (selected !== owned.keychain) throw new Error('The isolated home did not select the run-owned macOS Keychain')
  } catch (error) {
    if (!isNew) throw error
    try {
      cleanupHostedMacRuntimeKeychain(paths)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Could not prepare or restore the macOS runtime Keychain')
    }
    throw error
  }
}

export function cleanupHostedMacRuntimeKeychain(paths: RunPaths): void {
  const owned = hostedKeychainPaths(paths)
  if (!owned || !existsSync(owned.state)) return
  const { defaultKeychain, searchList } = JSON.parse(readFileSync(owned.state, 'utf8')) as {
    defaultKeychain: string
    searchList: string[]
  }
  runtimeSecurity(['list-keychains', '-d', 'user', '-s', ...searchList])
  runtimeSecurity(['default-keychain', '-d', 'user', '-s', defaultKeychain])
  if (existsSync(owned.keychain)) runtimeSecurity(['delete-keychain', owned.keychain])
  rmSync(owned.state)
}

// UNUserNotificationCenter rejects the ad-hoc signed Electron download. Sign an isolated copy;
// never modify the developer's node_modules runtime or import a certificate into their login keychain.
export async function prepareMacRuntime(paths: RunPaths, targetRoot: string): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('macOS runtime preparation requires macOS')
  const executable = macRuntimeExecutable(paths)
  const runtimeRoot = join(paths.installed, 'signed-runtime')
  if (existsSync(runtimeRoot)) throw new Error('The isolated signed runtime already exists')
  const targetRequire = createRequire(join(targetRoot, 'package.json'))
  const electronPackage = targetRequire.resolve('electron/package.json')
  const source = join(dirname(electronPackage), 'dist', 'Electron.app')
  const app = join(runtimeRoot, 'Electron.app')
  mkdirSync(runtimeRoot, { recursive: true })
  let cleanupKeychain: (() => Promise<void>) | undefined
  try {
    let keychain: string | undefined
    if (process.env.CSC_LINK) {
      if (process.env.GITHUB_ACTIONS !== 'true')
        throw new Error('Certificate import is restricted to isolated CI runners')
      const builderRequire = createRequire(targetRequire.resolve('electron-builder'))
      const libRequire = createRequire(builderRequire.resolve('app-builder-lib'))
      const { createKeychain, removeKeychain } = builderRequire('app-builder-lib/out/codeSign/macCodeSign')
      const { TmpDir } = libRequire('temp-file')
      const temporaryDirectory = new TmpDir()
      const signingRoot = join(paths.private, 'mac-signing')
      mkdirSync(join(signingRoot, 'cache'), { recursive: true })
      const originalTemporaryRoot = process.env.APP_BUILDER_TMP_DIR
      const originalCache = process.env.ELECTRON_BUILDER_CACHE
      const keychains = keychainPaths(execFileSync('security', ['list-keychains', '-d', 'user'], { encoding: 'utf8' }))
      process.env.APP_BUILDER_TMP_DIR = signingRoot
      process.env.ELECTRON_BUILDER_CACHE = join(signingRoot, 'cache')
      cleanupKeychain = async () => {
        try {
          execFileSync('security', ['list-keychains', '-d', 'user', '-s', ...keychains], { stdio: 'ignore' })
          if (keychain) await removeKeychain(keychain)
          await temporaryDirectory.cleanup()
        } finally {
          if (originalTemporaryRoot === undefined) delete process.env.APP_BUILDER_TMP_DIR
          else process.env.APP_BUILDER_TMP_DIR = originalTemporaryRoot
          if (originalCache === undefined) delete process.env.ELECTRON_BUILDER_CACHE
          else process.env.ELECTRON_BUILDER_CACHE = originalCache
          rmSync(signingRoot, { recursive: true, force: true })
        }
      }
      const imported = await createKeychain({
        tmpDir: temporaryDirectory,
        cscLink: process.env.CSC_LINK,
        cscKeyPassword: process.env.CSC_KEY_PASSWORD ?? '',
        currentDir: signingRoot
      }).catch(() => {
        throw new Error('macOS signing certificate import failed')
      })
      keychain = imported.keychainFile
    }
    const identities = execFileSync(
      'security',
      ['find-identity', '-v', '-p', 'codesigning', ...(keychain ? [keychain] : [])],
      { encoding: 'utf8' }
    )
    const candidates = [...identities.matchAll(/\b([A-Fa-f0-9]{40}) "(Developer ID Application: [^"]+)"/g)]
    const requested = process.env.CHERRY_E2E_MAC_SIGN_IDENTITY
    const matches = candidates.filter((match) => !requested || match[1] === requested || match[2] === requested)
    if (matches.length !== 1)
      throw new Error('Set CHERRY_E2E_MAC_SIGN_IDENTITY to one installed Developer ID Application identity')
    cpSync(source, app, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
    const workspaceId = createHash('sha256').update(realpathSync(targetRoot)).digest('hex').slice(0, 12)
    const name = `Cherry Studio E2E ${workspaceId}`
    const identifier = `com.cherrystudio.e2e.${workspaceId}`
    const bundleIdentities = [
      { path: join(app, 'Contents', 'Info.plist'), identifier, name, displayName: name },
      ...['', ' (Renderer)', ' (GPU)', ' (Plugin)'].map((suffix) => ({
        path: join(app, 'Contents', 'Frameworks', `Electron Helper${suffix}.app`, 'Contents', 'Info.plist'),
        identifier: `${identifier}.helper`,
        name: suffix ? `${name} Helper${suffix}` : name,
        displayName: `${name} Helper${suffix}`
      }))
    ]
    for (const bundle of bundleIdentities) {
      for (const [key, value] of Object.entries({
        CFBundleIdentifier: bundle.identifier,
        CFBundleName: bundle.name,
        CFBundleDisplayName: bundle.displayName
      })) {
        execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, bundle.path], { stdio: 'ignore' })
      }
    }
    await signAsync({
      app,
      identity: matches[0][1],
      keychain,
      platform: 'darwin',
      version: targetRequire(electronPackage).version,
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      optionsForFile: () => ({ hardenedRuntime: false })
    })
    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'ignore' })
    if (!existsSync(executable)) throw new Error('Signed Electron executable is missing')
    mkdirSync(paths.logs, { recursive: true })
    writeFileSync(
      join(paths.logs, 'mac-runtime-identity.json'),
      JSON.stringify({ executable, bundles: bundleIdentities }),
      {
        mode: 0o600
      }
    )
  } catch (error) {
    rmSync(runtimeRoot, { recursive: true, force: true })
    throw error
  } finally {
    await cleanupKeychain?.()
  }
}
