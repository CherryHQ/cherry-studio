import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  detectHomebrewUpgradeCommand,
  findSiblingNpmPrefix,
  ownsPnpmExecutable,
  resolveBunGlobalRoot
} from '../upgradeOwnership'

describe('upgradeOwnership', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'upgrade-ownership-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These fixtures use POSIX shell shims and symlinks.
  it.skipIf(process.platform === 'win32')('verifies pnpm ownership for POSIX shell wrapper shims', async () => {
    const pnpmRoot = path.join(root, 'pnpm-global', 'node_modules')
    const pkgDir = path.join(pnpmRoot, '@anthropic-ai', 'claude-code')
    const binDir = path.join(root, 'pnpm-bin')
    await mkdir(pkgDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'cli.js' } })
    )
    const targetCli = path.join(pkgDir, 'cli.js')
    await writeFile(targetCli, '#!/usr/bin/env node\nconsole.log("2.1.325")\n')
    const shim = path.join(binDir, 'claude')
    await writeFile(
      shim,
      `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node "$basedir/../pnpm-global/node_modules/@anthropic-ai/claude-code/cli.js" "$@"\n`
    )
    await chmod(shim, 0o755)

    expect(await ownsPnpmExecutable(pnpmRoot, '@anthropic-ai/claude-code', shim)).toBe(true)
    expect(await ownsPnpmExecutable(pnpmRoot, '@openai/codex', shim)).toBe(false)

    const unrelated = path.join(binDir, 'other')
    await writeFile(unrelated, '#!/bin/sh\nexec /usr/bin/true\n')
    expect(await ownsPnpmExecutable(pnpmRoot, '@anthropic-ai/claude-code', unrelated)).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These fixtures use the POSIX fnm/nvm prefix layout.
  it.skipIf(process.platform === 'win32')(
    'finds a sibling npm executable for fnm/nvm-style global installs',
    async () => {
      const prefix = path.join(root, 'fnm', 'node-versions', 'v22.0.0', 'installation')
      const globalRoot = path.join(prefix, 'lib', 'node_modules')
      const pkgDir = path.join(globalRoot, '@anthropic-ai', 'claude-code')
      const binDir = path.join(prefix, 'bin')
      await mkdir(pkgDir, { recursive: true })
      await mkdir(binDir, { recursive: true })
      await writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'cli.js' } })
      )
      const cliFile = path.join(pkgDir, 'cli.js')
      await writeFile(cliFile, '#!/usr/bin/env node\n')
      const siblingNpm = path.join(binDir, 'npm')
      await writeFile(siblingNpm, '#!/bin/sh\nexit 0\n')
      await chmod(siblingNpm, 0o755)

      const linkedBin = path.join(root, 'local-bin')
      await mkdir(linkedBin, { recursive: true })
      const entry = path.join(linkedBin, 'claude')
      await symlink(cliFile, entry)

      const result = await findSiblingNpmPrefix(entry, '@anthropic-ai/claude-code')
      expect(result?.npmCommand).toBe(await realpath(siblingNpm))
      expect(result?.globalRoot).toBe(await realpath(globalRoot))

      await rm(siblingNpm)
      expect(await findSiblingNpmPrefix(entry, '@anthropic-ai/claude-code')).toBeUndefined()
    }
  )

  it('resolves bun global root from BUN_INSTALL or home directory', () => {
    expect(resolveBunGlobalRoot({ BUN_INSTALL: '/custom/bun' }, '/home/alice')).toBe(
      path.join('/custom/bun', 'install', 'global', 'node_modules')
    )
    expect(resolveBunGlobalRoot({}, '/home/alice')).toBe(
      path.join('/home/alice', '.bun', 'install', 'global', 'node_modules')
    )
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Homebrew Caskroom/Cellar paths are POSIX layouts.
  it.skipIf(process.platform === 'win32')(
    'detects Homebrew cask and formula upgrade commands from realpath',
    async () => {
      const caskFile = path.join(root, 'opt', 'homebrew', 'Caskroom', 'claude-code', '2.1.325', 'claude')
      const cellarFile = path.join(root, 'opt', 'homebrew', 'Cellar', 'opencode', '1.0.0', 'bin', 'opencode')
      const plainFile = path.join(root, 'usr-local-plain', 'claude')
      await mkdir(path.dirname(caskFile), { recursive: true })
      await mkdir(path.dirname(cellarFile), { recursive: true })
      await mkdir(path.dirname(plainFile), { recursive: true })
      await writeFile(caskFile, 'binary')
      await writeFile(cellarFile, 'binary')
      await writeFile(plainFile, 'binary')

      const caskLink = path.join(root, 'brew-claude')
      await symlink(caskFile, caskLink)

      expect(await detectHomebrewUpgradeCommand(caskLink)).toBe('brew upgrade --cask claude-code')
      expect(await detectHomebrewUpgradeCommand(cellarFile)).toBe('brew upgrade opencode')
      expect(await detectHomebrewUpgradeCommand(plainFile)).toBeUndefined()
    }
  )
})
