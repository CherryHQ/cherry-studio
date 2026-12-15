import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const SANDBOX_BUNDLE_ENTRIES = ['extHostSupervisor.mjs', 'pluginWorkerBootstrap.mjs'] as const

/** Ensures `out/sandbox-plugin` bundles exist before integration tests run so CI never skips them silently. */
export function ensureSandboxPluginBundle(): string {
  const bundleDir = path.resolve('out/sandbox-plugin')
  const hasAllEntries = SANDBOX_BUNDLE_ENTRIES.every((entry) => existsSync(path.join(bundleDir, entry)))
  if (hasAllEntries) {
    return bundleDir
  }

  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  execFileSync(pnpmCmd, ['run', 'build:sandbox-plugin'], {
    stdio: 'pipe',
    shell: process.platform === 'win32'
  })

  for (const entry of SANDBOX_BUNDLE_ENTRIES) {
    const fullPath = path.join(bundleDir, entry)
    if (!existsSync(fullPath)) {
      throw new Error(`Expected built sandbox bundle entry at ${fullPath}`)
    }
  }
  return bundleDir
}
