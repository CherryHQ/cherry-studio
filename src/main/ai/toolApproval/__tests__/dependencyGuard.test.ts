import { describe, expect, it } from 'vitest'

import { detectGlobalInstall, detectMiseMutation } from '../dependencyGuard'

describe('detectGlobalInstall — identifies global/shared installs', () => {
  it.each([
    'npm i -g typescript',
    'npm install --global eslint',
    'pnpm add -g prettier',
    'bun add -g cowsay',
    'bun install --global vitest',
    'sudo npm install -g pm2',
    'NPM_CONFIG_PREFIX=/x npm i -g foo',
    'yarn global add serve',
    'uv tool install ruff',
    'pipx install black',
    'pip install --user requests',
    'pip3 install --break-system-packages numpy',
    'pip install --system flask',
    'uv pip install --system pandas',
    'cargo install ripgrep',
    'go install example.com/tool@latest',
    'gem install rubocop',
    'brew install jq',
    'sudo apt-get install jq',
    'dotnet tool install --global dotnetsay',
    'ls && npm i -g webpack'
  ])('flags: %s', async (cmd) => {
    await expect(detectGlobalInstall(cmd, 'bash')).resolves.not.toBeNull()
  })
})

describe('detectGlobalInstall — allows project-local & ephemeral', () => {
  it.each([
    'bun install',
    'bun install lodash',
    'bun add zod',
    'npm install',
    'npm ci',
    'pnpm install',
    'uv pip install requests',
    'uv run python script.py',
    'uvx ruff check',
    'bun x cowsay hi',
    'npx tsc --noEmit',
    'mise registry fd',
    'mise ls --json',
    'mise which fd',
    'mise x -- fd --version',
    'cargo build',
    'go get example.com/library',
    'dotnet tool install --local dotnetsay',
    // `-g` only as a substring of a package name, not a standalone flag
    'bun add some-g-pkg',
    'rg --glob "*.ts" pattern'
  ])('allows: %s', async (cmd) => {
    await expect(detectGlobalInstall(cmd, 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation(cmd, 'bash')).resolves.toBeNull()
  })
})

describe('detectGlobalInstall — segment isolation', () => {
  it('does not flag when manager and flag are in different chained segments', async () => {
    // `-g` here belongs to grep, not to npm install.
    await expect(detectGlobalInstall('npm install lodash && grep -g foo bar', 'bash')).resolves.toBeNull()
  })

  it('returns a human-readable reason string', async () => {
    await expect(detectGlobalInstall('uv tool install ruff', 'bash')).resolves.toMatch(/uv tool install/)
  })
})

// Catches ordinary-install detection hiding a managed-state mutation in either compound order.
describe('independent install and mise detection', () => {
  it.each([
    ['mise use -g fd', null, 'direct mise mutation (use cli_search / cli_install)'],
    [
      'npm i -g x && mise use -g fd',
      'global JS package install (-g/--global)',
      'direct mise mutation (use cli_search / cli_install)'
    ],
    [
      'mise use -g fd && npm i -g x',
      'global JS package install (-g/--global)',
      'direct mise mutation (use cli_search / cli_install)'
    ],
    ['apt install x', 'system package-manager install', null],
    ['cargo install x', 'cargo install (persistent user tool)', null],
    ['pipx install x', 'pipx install (global)', null]
  ])('classifies %s', async (command, globalInstall, miseMutation) => {
    await expect(detectGlobalInstall(command, 'bash')).resolves.toBe(globalInstall)
    await expect(detectMiseMutation(command, 'bash')).resolves.toBe(miseMutation)
  })

  it.each([
    ...['use', 'install', 'uninstall', 'remove', 'rm', 'prune', 'upgrade', 'update', 'reshim', 'trust', 'untrust'].map(
      (verb) => `mise ${verb} fd`
    ),
    ...['plugin', 'plugins'].flatMap((noun) =>
      ['install', 'uninstall', 'update'].map((verb) => `mise ${noun} ${verb} custom`)
    ),
    ...['setting', 'settings'].flatMap((noun) => ['set', 'unset'].map((verb) => `mise ${noun} ${verb} key`)),
    'mise use -g github:owner/tool',
    'mise plugins install custom https://example.com/plugin'
  ])('detects managed-state mutation: %s', async (command) => {
    await expect(detectGlobalInstall(command, 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation(command, 'bash')).resolves.toBe(
      'direct mise mutation (use cli_search / cli_install)'
    )
  })

  it.each(['&&', '||', ';', '\n', '|'])('isolates segments across %s', async (separator) => {
    await expect(detectGlobalInstall(`npm install lodash ${separator} grep -g foo bar`, 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation(`mise ls ${separator} install fd`, 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation(`mise plugins ${separator} install custom`, 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation(`mise settings ${separator} set key`, 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation(`npm i -g x ${separator} mise use -g fd`, 'bash')).resolves.toBe(
      'direct mise mutation (use cli_search / cli_install)'
    )
  })

  it('preserves first-match-in-first-segment install evidence', async () => {
    await expect(detectGlobalInstall('cargo install x && npm i -g x', 'bash')).resolves.toBe(
      'cargo install (persistent user tool)'
    )
    await expect(detectGlobalInstall('npm i -g x && cargo install x', 'bash')).resolves.toBe(
      'global JS package install (-g/--global)'
    )
  })
})

describe('matches executed commands, not command text', () => {
  it.each([
    'git commit -m "docs: explain mise use for tools"',
    'git commit -m "fix: go install path in README"',
    'grep -rn "mise install" docs',
    'echo "run npm i -g pnpm first"',
    "cat > README.md <<'EOF'\nbrew install jq\nmise use fd\nEOF",
    'rg "cargo install" -g "*.md"'
  ])('ignores quoted or written text: %s', async (command) => {
    await expect(detectGlobalInstall(command, 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation(command, 'bash')).resolves.toBeNull()
  })

  it.each([
    ['npm install --location=global typescript', 'global JS package install (-g/--global)'],
    ['npm i "-g" typescript', 'global JS package install (-g/--global)'],
    ['npm i -gD typescript', 'global JS package install (-g/--global)'],
    ['pip3.12 install --user requests', 'global pip install (--user/--system/--break-system-packages)'],
    ['python3 -m pip install --user requests', 'global pip install (--user/--system/--break-system-packages)'],
    ['sudo apt-get -y install jq', 'system package-manager install'],
    ['cargo +nightly install ripgrep', 'cargo install (persistent user tool)'],
    ["bash -c 'npm i -g x'", 'global JS package install (-g/--global)'],
    ["bash <<'EOF'\nbrew install jq\nEOF", 'system package-manager install']
  ])('detects executed install: %s', async (command, reason) => {
    await expect(detectGlobalInstall(command, 'bash')).resolves.toBe(reason)
  })

  it('detects mise mutations run through a nested shell', async () => {
    await expect(detectMiseMutation("sh -c 'mise use -g fd'", 'bash')).resolves.toBe(
      'direct mise mutation (use cli_search / cli_install)'
    )
    for (const command of [
      "sh >/dev/null <<< 'mise use -g fd'",
      "bash 2>&1 <<< 'mise install node'",
      "sh <<< 'echo ok' <<< 'mise use -g fd'",
      "sh <<'EOF' <<< 'mise use -g fd'\necho ok\nEOF"
    ]) {
      await expect(detectMiseMutation(command, 'bash')).resolves.toBe(
        'direct mise mutation (use cli_search / cli_install)'
      )
    }
    for (const command of ["sh >/dev/null <<< 'npm i -g typescript'", "sh <<< 'echo ok' <<< 'npm i -g typescript'"]) {
      await expect(detectGlobalInstall(command, 'bash')).resolves.toBe('global JS package install (-g/--global)')
    }
  })

  it('parses PowerShell commands with the PowerShell grammar', async () => {
    await expect(detectGlobalInstall('npm install -g typescript; Write-Output "done"', 'powershell')).resolves.toBe(
      'global JS package install (-g/--global)'
    )
    await expect(detectMiseMutation('Write-Output "mise use fd"', 'powershell')).resolves.toBeNull()
  })

  it('handles Object.prototype subcommands without crashing or bypassing chained guards', async () => {
    await expect(detectMiseMutation('mise toString', 'bash')).resolves.toBeNull()
    await expect(detectMiseMutation('mise constructor', 'bash')).resolves.toBeNull()
    await expect(detectGlobalInstall('rg toString src && npm install -g typescript', 'bash')).resolves.toBe(
      'global JS package install (-g/--global)'
    )
    await expect(detectMiseMutation('echo toString && mise use -g fd', 'bash')).resolves.toBe(
      'direct mise mutation (use cli_search / cli_install)'
    )
  })
})
