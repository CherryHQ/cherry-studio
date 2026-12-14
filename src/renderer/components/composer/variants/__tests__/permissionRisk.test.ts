import { describe, expect, it } from 'vitest'

import { AgentToolsType } from '@renderer/components/chat/messages/tools/shared/agentToolTypes'
import { getPermissionRiskEffects } from '@shared/ai/permissionRisk'

describe('getPermissionRiskEffects', () => {
  it('flags recursive deletes as destructive and irreversible', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'rm -rf ./dist' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('flags downloads as network operations', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'curl https://example.com/app.zip -o app.zip' })
    ).toContain('network')
  })

  it('flags file writes as destructive and irreversible without reading command text', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Write, { file_path: '/tmp/note.md' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('flags web fetching as a network operation', () => {
    expect(getPermissionRiskEffects(AgentToolsType.WebFetch, { url: 'https://example.com' })).toContain('network')
  })

  it('flags deletes hidden inside command substitution', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'result=$(rm -rf ./dist) && echo "$result"' })
    ).toEqual(expect.arrayContaining(['destructive', 'irreversible']))
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'echo `rm -rf ./dist`' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('flags disk wipes and content destruction', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'dd if=/dev/zero of=/tmp/wipe.img bs=1M count=1' })
    ).toEqual(expect.arrayContaining(['destructive', 'irreversible']))
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'truncate -s 0 data.db' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'echo hi > notes.txt' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('flags moves as destructive but reversible', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'mv old.txt new.txt' })).toEqual(['destructive'])
  })

  it('flags copies that may overwrite their destination as destructive', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'cp config.json backup/config.json' })).toEqual([
      'destructive'
    ])
  })

  it('treats PowerShell -WhatIf previews as non-destructive', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Remove-Item -Recurse ./dist -WhatIf' })).toEqual(
      []
    )
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Move-Item a.txt b.txt -WhatIf' })).toEqual([])
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Get-Item x -WhatIf; Remove-Item ./dist' })
    ).toEqual(expect.arrayContaining(['destructive', 'irreversible']))
  })

  it('does not mistake arrow functions for shell redirection', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: "node -e 'list.map((x) => x)'" })).toEqual([])
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: "node -e 'print(a >= b)'" })).toEqual([])
  })

  it('flags remote transfers and remote execution as network operations', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'scp report.txt user@host:/tmp' })).toContain(
      'network'
    )
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'ssh user@host uptime' })).toContain('network')
  })

  it('treats background output retrieval as read-only', () => {
    expect(getPermissionRiskEffects(AgentToolsType.BashOutput, { bash_id: 'bash-1', filter: 'rm -rf' })).toEqual([])
  })

  it('flags git clone as a network operation', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'git clone git@github.com:user/repo.git' })
    ).toContain('network')
  })

  it('does not mistake descriptor duplication for file redirection', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'vitest run 2>&1 | head' })).toEqual([])
  })

  it('flags path-qualified delete commands', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: '/usr/bin/rm -rf ./dist' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('ignores keywords in the human-readable description', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, {
        command: 'pnpm install',
        description: 'Install dependencies after removing old node_modules from https://example.com/docs'
      })
    ).toEqual([])
  })

  it('flags file shredding and unlinking as destructive', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'shred -u secret.txt' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'unlink old-link' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('flags netcat-style tools as network operations', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'ncat -l 8080' })).toContain('network')
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'socat TCP-LISTEN:8080 -' })).toContain('network')
  })

  it('flags batch deletion via find', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: "find ./dist -name '*.tmp' -delete" })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('flags download and remote-connection tools as network operations', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'aria2c --seed-time=0 release.torrent' })
    ).toContain('network')
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'telnet example.com 80' })).toContain('network')
  })

  it('flags redirection attached directly to a word', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'echo hi>notes.txt' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('flags combined stdout/stderr file redirects but not fd operations', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'make >& build.log' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'make >&-' })).toEqual([])
  })

  it('flags git operations that discard work', () => {
    for (const command of ['git clean -fd', 'git reset --hard HEAD~1', 'git branch -D stale']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
    }
  })

  it('leaves safe git operations unflagged', () => {
    for (const command of ['git clean -n', 'git checkout main', 'git status']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual([])
    }
  })

  it('does not treat /dev/null redirects as file writes', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'ls foo 2>/dev/null' })).toEqual([])
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'pnpm lint > /dev/null 2>&1' })).toEqual([])
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'command -v rg >/dev/null' })).toEqual([])
  })

  it('still flags real file writes alongside /dev/null discards', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'cmd > /dev/null; echo x > real.txt' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('does not leak git flags across command boundaries', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'git clean -n && grep -f patterns.txt list' })
    ).toEqual([])
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'git branch --show-current && make -DDEBUG=1' })
    ).toEqual([])
  })

  it('does not leak find flags across command boundaries', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'find . -type f && echo -delete' })).toEqual([])
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'find . -type f; echo -delete' })).toEqual([])
  })

  it('leaves explicit git clean dry runs unflagged', () => {
    for (const command of ['git clean -n -f', 'git clean --dry-run -f', 'git clean -ndf']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual([])
    }
  })
  it('does not treat ssh key tooling as network activity', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'ssh-keygen -t ed25519' })).toEqual([])
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'ssh-add -l' })).toEqual([])
  })

  it('leaves git push dry runs without the irreversible warning', () => {
    for (const command of ['git push --dry-run', 'git push -n origin main']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).not.toContain('irreversible')
    }
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'git push origin main' })).toContain('irreversible')
  })

  it('flags PowerShell destructive and network verbs', () => {
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Remove-Item -Recurse -Force ./dist' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Clear-Content data.db' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Invoke-WebRequest -Method Get' })).toContain(
      'network'
    )
  })
  it('flags git clean with f anywhere in a short-option bundle', () => {
    for (const command of ['git clean -df', 'git clean -xdf', 'git clean -fd', 'git clean --force -d']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
    }
  })

  it('scopes preview flags to their own newline-separated command', () => {
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, {
        command: 'git push origin main\ngit push --dry-run origin preview'
      })
    ).toContain('irreversible')
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'git clean -fd\ngit clean -n' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
    expect(
      getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Remove-Item ./dist\nRemove-Item ./x -WhatIf' })
    ).toEqual(expect.arrayContaining(['destructive', 'irreversible']))
  })

  it('only treats enabled -WhatIf forms as PowerShell previews', () => {
    for (const command of ['Remove-Item -Recurse ./dist -WhatIf:$false', 'Remove-Item ./dist -WhatIf:$flag']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
    }
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'Move-Item a b -WhatIf:$false' })).toContain(
      'destructive'
    )
    for (const command of ['Remove-Item ./dist -WhatIf', 'Remove-Item ./dist -WhatIf:$true']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual([])
    }
  })

  it('flags git subcommands preceded by global options', () => {
    for (const command of [
      'git -C repo clean -df',
      'git -C repo clean -xfd',
      'git --git-dir=/x/.git clean -df',
      'git -c core.pager=cat clean -df'
    ]) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
    }
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'git -C repo clean -n -f' })).toEqual([])
  })

  it('flags redirection attached to a quoted argument', () => {
    for (const command of ['printf "new">config.txt', 'echo "a">f.txt', 'echo `x`>f.txt', "echo 'a'>f.txt"]) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
    }
  })

  it('flags git commands that discard working-tree edits', () => {
    for (const command of ['git restore .', 'git restore src', 'git checkout -- .', 'git checkout -- file.txt']) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
    }
  })

  it('leaves git branch switching and index-only restore unflagged', () => {
    for (const command of [
      'git checkout -b new',
      'git checkout main',
      'git switch feat',
      'git restore --staged .',
      'git restore --source=HEAD --staged file'
    ]) {
      expect(getPermissionRiskEffects(AgentToolsType.Bash, { command })).toEqual([])
    }
    expect(getPermissionRiskEffects(AgentToolsType.Bash, { command: 'git restore --staged --worktree .' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })

  it('evaluates raw PowerShell and lowercase shell tool names', () => {
    for (const toolName of ['PowerShell', 'powershell', 'pwsh']) {
      expect(getPermissionRiskEffects(toolName, { command: 'Remove-Item -Recurse -Force ./dist' })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
      expect(getPermissionRiskEffects(toolName, { command: 'Remove-Item -Recurse ./dist -WhatIf' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'rm ./scratch.txt -WhatIf' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'rm ./scratch.txt -WhatIf:$true' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'mv a.txt b.txt -WhatIf' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'cp a.txt b.txt -WhatIf' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'rm ./scratch.txt -WhatIf:$false' })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
      expect(getPermissionRiskEffects(toolName, { command: 'rm ./scratch.txt' })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
      for (const command of [
        'rm ./scratch.txt # -WhatIf',
        'rm ./scratch.txt <# -WhatIf #>',
        "rm ./scratch.txt '-WhatIf'",
        'rm ./scratch.txt "-WhatIf"',
        'rm ./scratch.txt -- -WhatIf',
        'Remove-Item ./dist # -WhatIf',
        'Remove-Item ./dist <# -WhatIf #>'
      ]) {
        expect(getPermissionRiskEffects(toolName, { command })).toEqual(
          expect.arrayContaining(['destructive', 'irreversible'])
        )
      }
      expect(getPermissionRiskEffects(toolName, { command: 'rm ./scratch.txt <# note #> -WhatIf' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'rm "a # b" -WhatIf' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'rm ./scratch.txt -WhatIf # dry run' })).toEqual([])
      expect(getPermissionRiskEffects(toolName, { command: 'mv a.txt b.txt # -WhatIf' })).toEqual(['destructive'])
      expect(getPermissionRiskEffects(toolName, { command: "Remove-Item -LiteralPath @'\nfoo' -WhatIf\n'@" })).toEqual(
        expect.arrayContaining(['destructive', 'irreversible'])
      )
      expect(
        getPermissionRiskEffects(toolName, { command: "Remove-Item -LiteralPath @'\nfoo' -WhatIf\n'@ -WhatIf" })
      ).toEqual([])
      expect(
        getPermissionRiskEffects(toolName, {
          command: 'Remove-Item ./scratch.txt <# Remove-Item preview #> -WhatIf'
        })
      ).toEqual([])
    }
    expect(getPermissionRiskEffects('pwsh', { command: 'Invoke-WebRequest https://example.com' })).toContain('network')
    expect(getPermissionRiskEffects('bash', { command: 'rm -rf ./dist' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
    expect(getPermissionRiskEffects('Bash', { command: 'rm ./scratch.txt -WhatIf' })).toEqual(
      expect.arrayContaining(['destructive', 'irreversible'])
    )
  })
})
