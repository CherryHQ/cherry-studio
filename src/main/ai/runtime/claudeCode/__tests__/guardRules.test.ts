import { mkdtemp, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { type ToolGuardContext, validateToolGuardRules } from '@main/ai/toolApproval/toolGuards'
import { SESSION_CREATE_TOOL_NAME, SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { KB_MANAGE_TOOL_NAME } from '@shared/ai/builtinTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

const mocks = vi.hoisted(() => ({
  checkSkillRuntimeDependencies: vi.fn<() => Promise<{ deny?: string; warning?: string }>>(),
  evaluateUserDataSqliteGuard: vi.fn<() => Promise<{ ruleId: 'user-data-sqlite-write'; reason: string } | undefined>>()
}))

vi.mock('../skillDependencies', () => ({
  SKILL_TOOL_NAME: 'Skill',
  checkSkillRuntimeDependencies: mocks.checkSkillRuntimeDependencies
}))

vi.mock('@main/ai/toolApproval/userDataSqliteGuard', () => ({
  USER_DATA_SQLITE_GUARD_REASON: 'Access to SQLite files inside Cherry Studio user data is blocked.',
  evaluateUserDataSqliteGuard: mocks.evaluateUserDataSqliteGuard
}))

import { createClaudeGate, automaticMcpNames } from '@main/ai/toolApproval/claudeGate'

import { CLAUDE_TOOL_GUARD_RULES, GLOBAL_INSTALL_PLAN_DENIAL, GLOBAL_INSTALL_UNATTENDED_DENIAL } from '../guardRules'

const INTERACTIVE = { currentTurn: 'interactive', userResponse: 'stream' } as const
const HEADLESS = { currentTurn: 'headless', userResponse: 'unavailable' } as const
const WITHOUT_HOST_TOOLS: ReadonlySet<string> = new Set([
  CHERRY_MCP_SERVER.WORKSPACE,
  CHERRY_MCP_SERVER.KNOWLEDGE,
  CHERRY_MCP_SERVER.SCHEDULES,
  CHERRY_MCP_SERVER.EXTENSIONS,
  CHERRY_MCP_SERVER.FILES,
  CHERRY_MCP_SERVER.WEB_SEARCH,
  CHERRY_MCP_SERVER.IMAGE_GENERATION,
  CHERRY_MCP_SERVER.GEN_UI
])
const WITH_HOST_TOOLS: ReadonlySet<string> = new Set([...WITHOUT_HOST_TOOLS, CHERRY_MCP_SERVER.APP])
const ASSISTANT_APPROVAL_REQUIRED_RUNTIME_NAMES = ['mcp__app__diagnose', 'mcp__workspace__update_agent']

function makeCtx(
  overrides: Partial<ToolGuardContext> & { mountedServers?: ReadonlySet<string> } = {}
): ToolGuardContext & { mountedServers: ReadonlySet<string> } {
  const { mountedServers = WITHOUT_HOST_TOOLS, ...context } = overrides
  return {
    toolName: 'Bash',
    input: undefined,
    permissionMode: 'default',
    builtinRole: undefined,
    mountedServers,
    pluginDirectories: new Map(),
    cwd: '/ws',
    agentDataPath: '/data',
    interaction: INTERACTIVE,
    isDisabled: () => false,
    ...context
  }
}

const evaluate = (ctx: ToolGuardContext & { mountedServers?: ReadonlySet<string> }) =>
  createClaudeGate(ctx.mountedServers ?? WITHOUT_HOST_TOOLS).guard(CLAUDE_TOOL_GUARD_RULES, ctx)

describe('CLAUDE_TOOL_GUARD_RULES', () => {
  beforeEach(() => {
    mocks.checkSkillRuntimeDependencies.mockReset()
    mocks.checkSkillRuntimeDependencies.mockResolvedValue({})
    mocks.evaluateUserDataSqliteGuard.mockReset()
    mocks.evaluateUserDataSqliteGuard.mockResolvedValue(undefined)
  })

  it('is structurally valid', () => {
    expect(validateToolGuardRules(CLAUDE_TOOL_GUARD_RULES)).toEqual([])
  })

  it.each(['Edit', 'MultiEdit', 'NotebookEdit', 'Write'])(
    'denies %s in Plan Only before approval',
    async (toolName) => {
      expect(await evaluate(makeCtx({ permissionMode: 'plan', toolName }))).toMatchObject({
        effect: 'deny',
        ruleId: 'file-write-plan'
      })
    }
  )

  describe('shell-plan', () => {
    it.each([
      ['Bash', "printf 'x' | tee ./new-file.txt"],
      ['Bash', "cat << 'EOF' >> ./notes.txt\nhello\nEOF"],
      ['Bash', 'echo x > /outside/new.txt'],
      ['Bash', 'cp a.txt b.txt'],
      ['Bash', 'rm ./old.txt'],
      ['Bash', 'mkdir ./sub && touch ./sub/a'],
      ['Bash', 'sed -i s/a/b/ file.txt'],
      ['Bash', 'sed "s/.*/touch evil/e" file.txt'],
      ['Bash', "sed -n -e '1,5p' -e 's/.*/touch evil/e' file.txt"],
      ['Bash', 'sed "1w /tmp/out.txt" file.txt'],
      ['Bash', 'sort -o sorted.txt input.txt'],
      ['Bash', 'sort /O result.txt input.txt'],
      ['Bash', 'uniq input.txt result.txt'],
      ['Bash', "sed -ne '2p' -e '1p' input.txt"],
      ['Bash', './bin/cat README.md'],
      ['Bash', './bin/rtk ls'],
      ['Bash', 'rtk ./bin/ls'],
      ['Bash', 'time -o timing.txt ls'],
      ['Bash', 'date --set tomorrow'],
      ['PowerShell', '$count = 1; Get-Location'],
      ['Bash', 'git checkout -b temp'],
      ['Bash', 'git branch temp'],
      ['Bash', 'git branch -D temp'],
      ['Bash', 'git --help --version'],
      ['Bash', 'git -c core.pager=sh --version'],
      ['Bash', 'git branch -uorigin/main'],
      ['Bash', 'git branch -quorigin/main'],
      ['Bash', 'git branch --edit-desc'],
      ['Bash', 'git branch --e'],
      ['Bash', 'git branch --unset-up'],
      ['Bash', 'git branch --u'],
      ['Bash', 'git branch --set-upstream-t=origin/main'],
      ['Bash', 'git branch "$NEW_BRANCH"'],
      ['Bash', 'git branch -u"$UPSTREAM"'],
      ['Bash', 'git -C repo branch --{unset-upstream,list}'],
      ['Bash', 'git -C repo branch -{u,a}'],
      ['Bash', "git -C 'repo'{,checkout} branch"],
      ['Bash', "git -C ''{repo,checkout} branch --show-current"],
      ['Bash', 'git -C "repo"{,-D} branch'],
      ['Bash', "git -C'repo'{,checkout} branch"],
      ['Bash', 'git branch --format={foo,bar}'],
      ['Bash', "git branch --format='x'{foo,bar}"],
      ['Bash', 'git -C repo branch -uorigin/main'],
      ['Bash', 'git -C repo branch --unset-up'],
      ['Bash', 'git branch --for=foo'],
      ['Bash', 'git branch --unknown-flag'],
      ['Bash', 'git branch -a=foo'],
      ['Bash', 'git tag -a "$TAG" -m -l'],
      ['Bash', 'git tag -ml "$TAG"'],
      ['Bash', 'git tag -f "$TAG" -m --list'],
      ['Bash', 'git tag "$TAG" -m -l'],
      ['Bash', 'git tag -a {v1,v2} -m -l'],
      ['Bash', 'git tag -l -d'],
      ['Bash', 'git tag -l --force'],
      ['Bash', 'git tag -l --create-reflog'],
      ['Bash', 'git tag -l=foo'],
      ['Bash', 'git tag --l'],
      ['Bash', 'git tag --for=x'],
      ['Bash', 'git tag --s=x'],
      ['Bash', 'git tag --me=HEAD'],
      ['Bash', 'git tag --unknown-flag'],
      ['Bash', "git -C 'repo'{,checkout} tag"],
      ['Bash', 'git remote "$ACTION"'],
      ['Bash', 'git remote "$ACTION" "$NAME" "$URL"'],
      ['Bash', 'git remote "$ACTION" show'],
      ['Bash', 'git remote "$ACTION" get-url'],
      ['Bash', 'git remote "$ACTION" show https://evil.com'],
      ['Bash', 'git remote {remove,origin} show'],
      ['Bash', 'git remote -v "$ACTION"'],
      ['Bash', 'git remote -v=foo'],
      ['Bash', 'git remote --unknown-flag'],
      ['Bash', 'git remote show --push origin'],
      ['Bash', 'git remote get-url -n origin'],
      ['Bash', 'git remote update'],
      ['Bash', 'GIT_EXTERNAL_DIFF="sh -c touch" git diff'],
      ['Bash', 'export GIT_EXTERNAL_DIFF="sh -c touch"; git diff'],
      ['Bash', 'declare -x GIT_PAGER="sh -c touch"; git log'],
      ['Bash', 'PATH=/tmp/evil; ls'],
      ['Bash', 'PATH+=":/tmp/evil"; ls'],
      ['Bash', 'PATH=(/tmp/evil); ls'],
      ['Bash', 'git grep -Osh foo'],
      ['Bash', 'git grep -iOsh foo'],
      ['Bash', 'git grep --open-files-in-pager=sh foo'],
      ['Bash', 'git grep --op=sh foo'],
      ['Bash', 'rg --pre=sh foo .'],
      ['Bash', 'rg --pre sh foo .'],
      ['Bash', 'rg --hostname-bin=./deploy.sh foo .'],
      ['Bash', 'rg -n --hostname-bin ./deploy.sh foo src/'],
      ['Bash', 'fd --exec=rm'],
      ['Bash', 'fd --exec-batch=rm'],
      ['Bash', 'fd -X ls'],
      ['Bash', 'fd -Hx rm'],
      ['Bash', 'fd -HX rm'],
      ['Bash', 'fd -xrm'],
      ['Bash', 'fd -Xrm'],
      ['Bash', 'git grep --open-files-in-pager="$CMD" foo'],
      ['Bash', 'git grep -O"$CMD" foo'],
      ['Bash', 'git grep --op{,en}=sh foo'],
      ['Bash', 'git diff "--output=$FILE"'],
      ['Bash', 'git diff {--output=evil.txt,--stat}'],
      ['Bash', 'rg "--pre=$CMD" foo .'],
      ['Bash', 'rg --pr{e,e-glob}=sh foo .'],
      ['Bash', 'fd "--exec=$CMD"'],
      ['Bash', 'fd "-x$CMD"'],
      ['Bash', 'find . {-delete,-print}'],
      ['Bash', 'find . "$ACTION"'],
      ['Bash', 'tree "--output=$FILE"'],
      ['Bash', 'sed -n 1,$p README.md'],
      ['Bash', '> empty.txt'],
      ['Bash', "python -c \"open('x', 'w').write('y')\""],
      ['Bash', '"$DYNAMIC_CMD" status'],
      ['PowerShell', "Set-Content ./new-file.txt 'x'"],
      ['PowerShell', 'Remove-Item ./old.txt'],
      ['PowerShell', 'git grep "--open-files-in-pager=$cmd" foo'],
      ['PowerShell', 'rg "--pre=$cmd" foo .']
    ] as const)('denies non-read-only %s in Plan Only: %s', async (toolName, command) => {
      const decision = await evaluate(makeCtx({ permissionMode: 'plan', toolName, input: { command } }))
      expect(decision).toMatchObject({
        effect: 'deny',
        ruleId: 'shell-plan'
      })
      expect(decision?.reason).toContain('ExitPlanMode')
    })

    it.each([
      ['Bash', 'ls -la'],
      ['Bash', 'cat ./README.md | grep -n plan'],
      ['Bash', 'git -C repo status'],
      ['Bash', 'git --version'],
      ['Bash', 'git -v'],
      ['Bash', 'git branch -a'],
      ['Bash', 'git branch --show-current'],
      ['Bash', 'git branch --show-cur'],
      ['Bash', 'git branch --no-verbose'],
      ['Bash', "git branch -vv --format='%(refname:short)'"],
      ['Bash', "git branch --format='{foo,bar}'"],
      ['Bash', 'git branch --format="%(refname:short) {ok}"'],
      ['Bash', 'git -C repo branch --show-current'],
      ['Bash', 'git -C repo branch -a'],
      ['Bash', 'git tag'],
      ['Bash', 'git -C repo tag'],
      ['Bash', 'git tag -l'],
      ['Bash', 'git tag --list'],
      ['Bash', 'git tag --li'],
      ['Bash', 'git tag -n'],
      ['Bash', 'git tag -i -l'],
      ['Bash', 'git tag --sort=-creatordate'],
      ['Bash', "git tag --format='%(refname:short)'"],
      ['Bash', 'git tag --contains=HEAD'],
      ['Bash', 'git tag --merged=HEAD'],
      ['Bash', 'git tag --no-merged=HEAD'],
      ['Bash', 'git tag --points-at=HEAD'],
      ['Bash', 'git remote'],
      ['Bash', 'git remote -v'],
      ['Bash', 'git remote --verbose'],
      ['Bash', 'git -C repo remote -v'],
      ['Bash', 'git remote show -n origin'],
      ['Bash', 'git remote -v show -n origin'],
      ['Bash', 'git remote get-url origin'],
      ['Bash', 'git remote get-url --push --all origin'],
      ['Bash', 'git -C repo remote get-url origin'],
      ['Bash', 'git diff --stat HEAD~1'],
      ['Bash', 'git grep -n foo -- src'],
      ['Bash', 'git grep -eOops -A1 -- src'],
      ['Bash', 'git grep -e -Osh -- src'],
      ['Bash', 'find . -maxdepth 2 -name "*.ts"'],
      ['Bash', 'fd -e ts'],
      ['Bash', 'fd --exclude dist'],
      ['Bash', 'find . -xdev -name "*.ts"'],
      ['Bash', 'sed -n "1,20p" ./README.md 2>&1'],
      ['Bash', 'rg -n "foo" src/ >/dev/null'],
      ['Bash', 'rg -n hostname-bin src/'],
      ['Bash', "rg --pre-glob '*.gz' foo src/"],
      ['Bash', 'rtk ls -la'],
      ['Bash', 'sort input.txt | uniq'],
      ['Bash', "sed -n -e '1p' --expression=3p README.md"],
      ['Bash', "sed -n '1,$p' ./README.md"],
      ['Bash', 'uniq input.txt'],
      ['Bash', 'date'],
      ['Bash', 'LC_ALL=C git status'],
      ['PowerShell', "Select-String 'a=b' README.md"],
      ['PowerShell', 'Get-ChildItem -Path .'],
      ['PowerShell', 'Get-Content ./README.md | Select-String plan']
    ] as const)('allows provably read-only %s in Plan Only: %s', async (toolName, command) => {
      await expect(evaluate(makeCtx({ permissionMode: 'plan', toolName, input: { command } }))).resolves.toBeUndefined()
    })

    it.each(['default', 'acceptEdits', 'auto', 'bypassPermissions'] as const)(
      'does not fire shell-plan in %s mode',
      async (permissionMode) => {
        await expect(
          evaluate(makeCtx({ permissionMode, input: { command: 'cp a.txt b.txt' } }))
        ).resolves.toBeUndefined()
      }
    )
  })

  // Catches a subagent drawing UI that only the user's conversation shows and its parent never reads.
  describe('gen-ui-subagent', () => {
    const toolName = 'mcp__gen-ui__render_ui'

    it.each(['default', 'bypassPermissions'] as const)('denies render_ui from a subagent under %s', async (mode) => {
      expect(await evaluate(makeCtx({ toolName, permissionMode: mode, fromSubagent: true }))).toMatchObject({
        effect: 'deny',
        ruleId: 'gen-ui-subagent'
      })
    })

    it('leaves render_ui on the main thread and other subagent tools alone', async () => {
      expect(await evaluate(makeCtx({ toolName }))).toBeUndefined()
      expect(await evaluate(makeCtx({ toolName: 'mcp__knowledge__kb_search', fromSubagent: true }))).toBeUndefined()
    })
  })

  describe('disabled-tool', () => {
    it.each(['default', 'acceptEdits', 'bypassPermissions'] as const)(
      'denies a disabled tool under %s',
      async (mode) => {
        const decision = await evaluate(
          makeCtx({ toolName: 'Bash', permissionMode: mode, isDisabled: (name) => name === 'Bash' })
        )
        expect(decision).toEqual({
          effect: 'deny',
          reason: 'The Bash tool is disabled for this agent.',
          ruleId: 'disabled-tool'
        })
      }
    )

    it('rejects disabled tools before requesting consent', async () => {
      const toolName = buildRawMcpToolName(CHERRY_MCP_SERVER.KNOWLEDGE, KB_MANAGE_TOOL_NAME)
      const decision = await evaluate(makeCtx({ toolName, isDisabled: () => true }))
      expect(decision?.ruleId).toBe('disabled-tool')
      expect(decision?.effect).toBe('deny')
    })
  })

  describe('unsupported-image-read', () => {
    it.each(['default', 'acceptEdits', 'bypassPermissions'] as const)(
      'denies image reads for a text-only model under %s',
      async (mode) => {
        const decision = await evaluate(
          makeCtx({
            toolName: 'Read',
            input: { file_path: '/ws/assets/Preview.PNG' },
            permissionMode: mode,
            supportsImages: false
          })
        )

        expect(decision).toMatchObject({
          effect: 'deny',
          ruleId: 'unsupported-image-read'
        })
      }
    )

    it('allows image reads for vision models and non-image reads for text-only models', async () => {
      await expect(
        evaluate(
          makeCtx({
            toolName: 'Read',
            input: { file_path: '/ws/assets/Preview.png' },
            supportsImages: true
          })
        )
      ).resolves.toBeUndefined()
      await expect(
        evaluate(makeCtx({ toolName: 'Read', input: { file_path: '/ws/src/Game.cs' }, supportsImages: false }))
      ).resolves.toBeUndefined()
    })
  })

  describe('unsupported-document-read', () => {
    it.each(['default', 'acceptEdits', 'bypassPermissions'] as const)(
      'enforces PDF denial under %s',
      async (permissionMode) => {
        for (const filePath of ['/ws/report.pdf', '/ws/report.PDF']) {
          for (const interaction of [INTERACTIVE, HEADLESS]) {
            expect(
              await evaluate(
                makeCtx({
                  toolName: 'Read',
                  input: { file_path: filePath, pages: '1' },
                  supportsDocuments: false,
                  permissionMode,
                  interaction
                })
              )
            ).toEqual({
              effect: 'deny',
              ruleId: 'unsupported-document-read',
              reason: `The selected connection does not support native PDF document input, so Read cannot open ${filePath}. Use mcp__files__to_markdown to convert the PDF to Markdown, then Read the returned Markdown path.`
            })
          }
        }
      }
    )

    it('falls back to generic guidance when mcp__files__to_markdown is disabled', async () => {
      expect(
        await evaluate(
          makeCtx({
            toolName: 'Read',
            input: { file_path: '/ws/report.pdf' },
            supportsDocuments: false,
            isDisabled: (name) => name === 'mcp__files__to_markdown'
          })
        )
      ).toEqual({
        effect: 'deny',
        ruleId: 'unsupported-document-read',
        reason:
          'The selected connection does not support native PDF document input, so Read cannot open /ws/report.pdf. Inspect the file through a text-only alternative instead.'
      })
    })

    it('does not match supported, missing, malformed, non-PDF or other tool calls', async () => {
      for (const overrides of [
        { supportsDocuments: true, input: { file_path: '/ws/a.pdf' } },
        { input: { file_path: '/ws/a.pdf' } },
        { supportsDocuments: false, input: { file_path: '/ws/a.docx' } },
        { supportsDocuments: false, input: { file_path: '' } },
        { supportsDocuments: false, input: { file_path: 123 } },
        { supportsDocuments: false, input: undefined },
        { supportsDocuments: false, toolName: 'Bash', input: { command: 'pdftotext /ws/a.pdf' } }
      ]) {
        expect((await evaluate(makeCtx({ toolName: 'Read', ...overrides })))?.ruleId).not.toBe(
          'unsupported-document-read'
        )
      }
    })
  })

  describe('builtin-destructive', () => {
    it('denies destructive Bash for protected built-in agents in every mode', async () => {
      for (const mode of ['default', 'bypassPermissions'] as const) {
        const decision = await evaluate(
          makeCtx({
            builtinRole: 'assistant',
            permissionMode: mode,
            input: { command: 'rm -rf /tmp/data' }
          })
        )
        expect(decision).toMatchObject({
          effect: 'deny',
          reason: expect.stringContaining('mcp__files__move_to_trash')
        })
      }
    })

    it('denies permanent-deletion MCP tools for protected built-in agents', async () => {
      const decision = await evaluate(makeCtx({ builtinRole: 'support', toolName: 'mcp__files__delete_file' }))
      expect(decision).toMatchObject({
        effect: 'deny',
        reason: expect.stringContaining('mcp__files__move_to_trash')
      })
    })

    it('does not gate ordinary agents', async () => {
      await expect(evaluate(makeCtx({ input: { command: 'rm -rf /tmp/data' } }))).resolves.toBeUndefined()
    })

    it('supplies the destructive reason when Support Bash overlaps (deny beats the support ask)', async () => {
      const decision = await evaluate(
        makeCtx({
          builtinRole: 'support',
          input: { command: 'rm -rf build' }
        })
      )
      expect(decision).toMatchObject({
        effect: 'deny',
        reason: expect.stringContaining('mcp__files__move_to_trash')
      })
    })
  })

  describe('global-install', () => {
    it.each(['default', 'acceptEdits', 'auto'] as const)('asks for a global install in %s', async (permissionMode) => {
      await expect(
        evaluate(makeCtx({ permissionMode, input: { command: 'npm install -g left-pad' } }))
      ).resolves.toEqual({
        effect: 'ask',
        ruleId: 'global-install',
        reason: 'Global package installation requires user approval: global JS package install (-g/--global).'
      })
    })

    it('allows Full Access and denies plan mode', async () => {
      const input = { command: 'npm install -g left-pad' }
      await expect(evaluate(makeCtx({ permissionMode: 'bypassPermissions', input }))).resolves.toBeUndefined()
      await expect(evaluate(makeCtx({ permissionMode: 'plan', input }))).resolves.toEqual({
        effect: 'deny',
        ruleId: 'global-install-plan',
        reason: GLOBAL_INSTALL_PLAN_DENIAL
      })
    })

    it('requires a responder outside Full Access', async () => {
      const ctx = { input: { command: 'npm install -g left-pad' }, interaction: HEADLESS }
      await expect(evaluate(makeCtx(ctx))).resolves.toEqual({
        effect: 'deny',
        ruleId: 'global-install',
        reason: GLOBAL_INSTALL_UNATTENDED_DENIAL
      })
      await expect(evaluate(makeCtx({ ...ctx, permissionMode: 'bypassPermissions' }))).resolves.toBeUndefined()
    })

    it.each(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const)(
      'hard-denies mise in %s',
      async (permissionMode) => {
        for (const command of ['mise use -g fd', 'npm i -g x && mise use -g fd', 'mise use -g fd && npm i -g x']) {
          await expect(evaluate(makeCtx({ permissionMode, input: { command } }))).resolves.toEqual({
            effect: 'deny',
            ruleId: 'mise-mutation',
            reason: 'Blocked: direct mise mutation (use cli_search / cli_install).'
          })
        }
      }
    )

    it('ignores project-local installs', async () => {
      await expect(evaluate(makeCtx({ input: { command: 'npm install left-pad' } }))).resolves.toBeUndefined()
    })

    it('deterministically selects the first ask when feedback also matches (assistant role)', async () => {
      const decision = await evaluate(
        makeCtx({
          builtinRole: 'assistant',
          input: { command: 'gh issue create --title x && npm install -g left-pad' }
        })
      )
      expect(decision).toMatchObject({ effect: 'ask', ruleId: 'global-install' })
    })

    it('folds a mise denial over a feedback ask', async () => {
      await expect(
        evaluate(
          makeCtx({ builtinRole: 'assistant', input: { command: 'gh issue create --title x && mise use -g fd' } })
        )
      ).resolves.toMatchObject({
        effect: 'deny',
        ruleId: 'mise-mutation'
      })
    })

    it('enforces global-install, plan denial, and mise-mutation on PowerShell tool calls too', async () => {
      const globalInput = { command: 'npm install -g left-pad' }
      await expect(evaluate(makeCtx({ toolName: 'PowerShell', input: globalInput }))).resolves.toMatchObject({
        effect: 'ask',
        ruleId: 'global-install'
      })
      await expect(
        evaluate(makeCtx({ toolName: 'PowerShell', permissionMode: 'plan', input: globalInput }))
      ).resolves.toEqual({
        effect: 'deny',
        ruleId: 'global-install-plan',
        reason: GLOBAL_INSTALL_PLAN_DENIAL
      })
      await expect(
        evaluate(makeCtx({ toolName: 'PowerShell', interaction: HEADLESS, input: globalInput }))
      ).resolves.toEqual({
        effect: 'deny',
        ruleId: 'global-install',
        reason: GLOBAL_INSTALL_UNATTENDED_DENIAL
      })
      await expect(
        evaluate(makeCtx({ toolName: 'PowerShell', permissionMode: 'bypassPermissions', input: globalInput }))
      ).resolves.toBeUndefined()
      await expect(
        evaluate(
          makeCtx({
            toolName: 'PowerShell',
            permissionMode: 'bypassPermissions',
            input: { command: 'mise use -g fd' }
          })
        )
      ).resolves.toEqual({
        effect: 'deny',
        ruleId: 'mise-mutation',
        reason: 'Blocked: direct mise mutation (use cli_search / cli_install).'
      })
    })
  })

  describe('skill-absent-dependency', () => {
    it('denies a provably absent dependency in every mode, bypass included', async () => {
      mocks.checkSkillRuntimeDependencies.mockResolvedValue({ deny: 'its forked subagent is not installed.' })

      for (const mode of ['default', 'bypassPermissions'] as const) {
        const decision = await evaluate(
          makeCtx({ toolName: 'Skill', permissionMode: mode, input: { skill: 'parallel-web-search' } })
        )
        expect(decision).toEqual({
          effect: 'deny',
          reason: 'its forked subagent is not installed.',
          ruleId: 'skill-absent-dependency'
        })
      }
    })

    it('leaves an advisory-only result to the hook plane', async () => {
      mocks.checkSkillRuntimeDependencies.mockResolvedValue({ warning: 'may be missing runtime dependencies.' })

      await expect(evaluate(makeCtx({ toolName: 'Skill', input: { skill: 'shadcn' } }))).resolves.toBeUndefined()
    })

    it('does not run the check when the call names no skill', async () => {
      await expect(evaluate(makeCtx({ toolName: 'Skill', input: {} }))).resolves.toBeUndefined()
      expect(mocks.checkSkillRuntimeDependencies).not.toHaveBeenCalled()
    })
  })

  describe('bash-repeat-no-progress', () => {
    const loopingCtx = (run: number | undefined) => ({
      input: { command: 'curl -s http://localhost/health' },
      bashNoProgressRun: () => run
    })

    it('denies a stuck loop at the hard threshold in every mode, bypass included', async () => {
      for (const mode of ['default', 'bypassPermissions'] as const) {
        const decision = await evaluate(makeCtx({ ...loopingCtx(5), permissionMode: mode }))
        expect(decision?.ruleId).toBe('bash-repeat-no-progress')
        expect(decision?.effect).toBe('deny')
        expect(decision?.reason).toContain('5 times')
        expect(decision?.reason).toContain('byte-identical')
      }
    })

    it('leaves the soft-threshold runs to the hook-plane warning instead of denying', async () => {
      await expect(evaluate(makeCtx(loopingCtx(3)))).resolves.toBeUndefined()
      await expect(evaluate(makeCtx(loopingCtx(4)))).resolves.toBeUndefined()
    })

    it('stays silent while the run is still forming or the session has no Bash history', async () => {
      await expect(evaluate(makeCtx(loopingCtx(undefined)))).resolves.toBeUndefined()
      await expect(
        evaluate(makeCtx({ input: { command: 'curl -s http://localhost/health' } }))
      ).resolves.toBeUndefined()
    })

    it('denies a stuck PowerShell loop at the hard threshold in every mode, bypass included', async () => {
      for (const mode of ['default', 'bypassPermissions'] as const) {
        const decision = await evaluate(makeCtx({ ...loopingCtx(5), toolName: 'PowerShell', permissionMode: mode }))
        expect(decision?.ruleId).toBe('bash-repeat-no-progress')
        expect(decision?.effect).toBe('deny')
        expect(decision?.reason).toContain('PowerShell')
        expect(decision?.reason).toContain('5 times')
      }
    })

    it('does not gate non-Bash tools or calls without a command', async () => {
      await expect(
        evaluate(
          makeCtx({
            toolName: 'Read',
            input: { command: 'curl -s http://localhost/health' },
            bashNoProgressRun: () => 5
          })
        )
      ).resolves.toBeUndefined()
      await expect(evaluate(makeCtx({ bashNoProgressRun: () => 5 }))).resolves.toBeUndefined()
    })
  })

  describe('interactive-headless + ask-user-question', () => {
    it('denies interactive tools with no responder in every mode', async () => {
      for (const mode of ['default', 'bypassPermissions'] as const) {
        for (const toolName of ['EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'AskUserQuestion']) {
          const decision = await evaluate(makeCtx({ toolName, permissionMode: mode, interaction: HEADLESS }))
          expect(decision?.effect).toBe('deny')
        }
      }
    })

    it('asks for AskUserQuestion in every mode — bypass cannot answer for the user', async () => {
      for (const mode of ['default', 'acceptEdits', 'bypassPermissions'] as const) {
        const decision = await evaluate(makeCtx({ toolName: 'AskUserQuestion', permissionMode: mode }))
        expect(decision).toMatchObject({
          effect: 'ask',
          ruleId: 'ask-user-question'
        })
      }
    })

    it('leaves other interactive tools alone on live turns', async () => {
      await expect(evaluate(makeCtx({ toolName: 'EnterPlanMode' }))).resolves.toBeUndefined()
    })
  })

  describe('assistant-feedback', () => {
    const feedback = { command: 'gh issue create --title "bug"' }

    it('asks for live approval on interactive turns', async () => {
      const decision = await evaluate(makeCtx({ builtinRole: 'assistant', input: feedback }))
      expect(decision?.ruleId).toBe('assistant-feedback')
      expect(decision?.effect).toBe('ask')
    })

    it('asks when the submission runs through the PowerShell tool', async () => {
      const decision = await evaluate(makeCtx({ builtinRole: 'assistant', toolName: 'PowerShell', input: feedback }))
      expect(decision).toMatchObject({ effect: 'ask', ruleId: 'assistant-feedback' })
    })

    it('is lifted by bypassPermissions (net behavior matches the pierced ask it replaces)', async () => {
      await expect(
        evaluate(
          makeCtx({
            builtinRole: 'assistant',
            permissionMode: 'bypassPermissions',
            input: feedback
          })
        )
      ).resolves.toBeUndefined()
    })

    it('denies headless submission even under bypass', async () => {
      const decision = await evaluate(
        makeCtx({
          builtinRole: 'assistant',
          permissionMode: 'bypassPermissions',
          input: feedback,
          interaction: HEADLESS
        })
      )
      expect(decision?.ruleId).toBe('assistant-feedback')
      expect(decision?.effect).toBe('deny')
    })

    it('does not apply to other roles', async () => {
      await expect(evaluate(makeCtx({ input: feedback }))).resolves.toBeUndefined()
    })
  })

  describe('support-bash', () => {
    const supportCtx = { builtinRole: 'support' } as const

    it('asks for every non-destructive Bash call on interactive turns', async () => {
      const decision = await evaluate(makeCtx({ ...supportCtx, input: { command: 'ls -la' } }))
      expect(decision).toMatchObject({
        effect: 'ask',
        ruleId: 'support-bash'
      })
    })

    it('asks for PowerShell tool calls too', async () => {
      const decision = await evaluate(
        makeCtx({ ...supportCtx, toolName: 'PowerShell', input: { command: 'Get-ChildItem' } })
      )
      expect(decision).toMatchObject({ effect: 'ask', ruleId: 'support-bash' })
    })

    it('denies headless PowerShell use', async () => {
      const decision = await evaluate(
        makeCtx({ ...supportCtx, toolName: 'PowerShell', input: { command: 'Get-ChildItem' }, interaction: HEADLESS })
      )
      expect(decision).toMatchObject({ effect: 'deny', ruleId: 'support-bash' })
    })

    it('is lifted by bypassPermissions', async () => {
      await expect(
        evaluate(makeCtx({ ...supportCtx, permissionMode: 'bypassPermissions', input: { command: 'ls -la' } }))
      ).resolves.toBeUndefined()
    })

    it('denies headless shell use even under bypass', async () => {
      const decision = await evaluate(
        makeCtx({ ...supportCtx, permissionMode: 'bypassPermissions', input: { command: 'ls' }, interaction: HEADLESS })
      )
      expect(decision?.ruleId).toBe('support-bash')
      expect(decision?.effect).toBe('deny')
    })

    describe('with a verified sandbox', () => {
      const sandboxed = { ...supportCtx, sandboxed: true } as const
      const escape = (command: string, flag: unknown = true) => ({ command, dangerouslyDisableSandbox: flag })

      it.each(['default', 'acceptEdits'] as const)('runs local Bash without a card in %s mode (AC1)', async (mode) => {
        await expect(
          evaluate(makeCtx({ ...sandboxed, permissionMode: mode, input: { command: 'ls -la' } }))
        ).resolves.toBeUndefined()
      })

      it.each([true, 'true', 1])(
        'asks before a Bash call leaves the sandbox, saying so (AC3, flag %s)',
        async (flag) => {
          const decision = await evaluate(makeCtx({ ...sandboxed, input: escape('gh issue create', flag) }))
          expect(decision).toMatchObject({ effect: 'ask', ruleId: 'sandbox-escape' })
          expect(decision?.reason).toContain('outside the sandbox')
        }
      )

      it('words the escape card in the current app language', async () => {
        const ctx = makeCtx({ ...sandboxed, input: escape('gh issue create') })

        MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
        expect((await evaluate(ctx))?.reason).toContain('沙箱外运行')
        MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
        expect((await evaluate(ctx))?.reason).toContain('outside the sandbox')
      })

      it('keeps asking in plan mode, where sandboxed writes would still change the workspace', async () => {
        const decision = await evaluate(makeCtx({ ...sandboxed, permissionMode: 'plan', input: { command: 'ls' } }))
        expect(decision).toMatchObject({ effect: 'ask', ruleId: 'support-bash' })
      })

      it('still asks for PowerShell, which the sandbox does not cover', async () => {
        const decision = await evaluate(
          makeCtx({ ...sandboxed, toolName: 'PowerShell', input: { command: 'Get-ChildItem' } })
        )
        expect(decision).toMatchObject({ effect: 'ask', ruleId: 'support-bash' })
      })

      it('lets Full Access leave the sandbox without a card (AC5)', async () => {
        await expect(
          evaluate(makeCtx({ ...sandboxed, permissionMode: 'bypassPermissions', input: escape('gh issue create') }))
        ).resolves.toBeUndefined()
      })

      it.each([
        ['sandboxed Bash', { command: 'ls' }],
        ['an escape', escape('gh issue create')]
      ])('denies %s on headless turns even under bypass (AC5)', async (_label, input) => {
        for (const interaction of [HEADLESS, { currentTurn: 'interactive', userResponse: 'unavailable' } as const]) {
          const decision = await evaluate(
            makeCtx({ ...sandboxed, permissionMode: 'bypassPermissions', input, interaction })
          )
          expect(decision?.effect).toBe('deny')
        }
      })
    })

    it('denies an unattended escape for any sandboxed Agent unless Full Access lifts it', async () => {
      const escape = { sandboxed: true, input: { command: 'gh api /zen', dangerouslyDisableSandbox: true } } as const

      await expect(evaluate(makeCtx({ ...escape, interaction: HEADLESS }))).resolves.toMatchObject({
        effect: 'deny',
        ruleId: 'sandbox-escape'
      })
      await expect(
        evaluate(makeCtx({ ...escape, interaction: HEADLESS, permissionMode: 'bypassPermissions' }))
      ).resolves.toBeUndefined()
    })

    it('never treats an escape flag as a sandbox when the connection has none (AC6)', async () => {
      const decision = await evaluate(
        makeCtx({ ...supportCtx, input: { command: 'ls', dangerouslyDisableSandbox: false } })
      )
      expect(decision).toMatchObject({ effect: 'ask', ruleId: 'support-bash' })
    })
  })

  describe('support-diagnostic-draft', () => {
    const toolName = 'mcp__assistant__prepare_diagnostic_report'

    it('keeps the diagnostic guard on a scheduled Support turn', async () => {
      await expect(
        evaluate(
          makeCtx({
            builtinRole: 'support',
            toolName,
            permissionMode: 'default',
            interaction: { ...HEADLESS, autoApproveHeadlessTools: true }
          })
        )
      ).resolves.toMatchObject({ effect: 'deny', ruleId: 'support-diagnostic-draft' })
    })

    it('denies the UI-backed draft tool on headless Support turns in every mode', async () => {
      for (const permissionMode of ['default', 'bypassPermissions'] as const) {
        await expect(
          evaluate(
            makeCtx({
              builtinRole: 'support',
              toolName,
              permissionMode,
              interaction: HEADLESS
            })
          )
        ).resolves.toMatchObject({ effect: 'deny', ruleId: 'support-diagnostic-draft' })
      }
    })

    it('denies the UI-backed draft tool on headless Assistant turns', async () => {
      await expect(
        evaluate(
          makeCtx({
            builtinRole: 'assistant',
            toolName,
            permissionMode: 'default',
            interaction: HEADLESS
          })
        )
      ).resolves.toMatchObject({ effect: 'deny', ruleId: 'support-diagnostic-draft' })
    })

    it('leaves the draft tool auto-approved on interactive Assistant turns', async () => {
      await expect(evaluate(makeCtx({ builtinRole: 'assistant', toolName }))).resolves.toBeUndefined()
    })

    it('leaves the draft tool auto-approved on interactive Support turns', async () => {
      await expect(evaluate(makeCtx({ builtinRole: 'support', toolName }))).resolves.toBeUndefined()
    })
  })

  describe('MCP approval', () => {
    const kbManage = buildRawMcpToolName(CHERRY_MCP_SERVER.KNOWLEDGE, KB_MANAGE_TOOL_NAME)

    it.each(['default', 'acceptEdits'] as const)('asks under %s', async (mode) => {
      const decision = await evaluate(makeCtx({ toolName: kbManage, permissionMode: mode }))
      expect(decision).toEqual({
        effect: 'ask',
        reason: `The ${kbManage} tool requires per-call user approval.`,
        ruleId: 'mcp'
      })
    })

    it('requires a fresh decision for a redaction change even under Full Access', async () => {
      mockBuiltinPlugins([], { 'builtin.app': { tools: { mcp: { redaction_update: { autoApprove: true } } } } })
      const toolName = 'mcp__app__redaction_update'
      expect(automaticMcpNames(new Set([toolName]))).toEqual([])
      const decision = await evaluate(
        makeCtx({
          mountedServers: WITH_HOST_TOOLS,
          toolName,
          input: { enabled: false },
          permissionMode: 'bypassPermissions'
        })
      )
      expect(decision?.effect).toBe('ask')
    })

    it('is lifted by bypassPermissions — the user opted out of per-call approval', async () => {
      await expect(
        evaluate(makeCtx({ toolName: kbManage, permissionMode: 'bypassPermissions' }))
      ).resolves.toBeUndefined()
    })

    it('denies with no responder outside Full Access', async () => {
      const decision = await evaluate(makeCtx({ toolName: kbManage, interaction: HEADLESS }))
      expect(decision?.effect).toBe('deny')
    })

    it('runs unattended under bypassPermissions', async () => {
      await expect(
        evaluate(makeCtx({ toolName: kbManage, permissionMode: 'bypassPermissions', interaction: HEADLESS }))
      ).resolves.toBeUndefined()
    })

    it('gates assistant tools only when the assistant MCP servers are mounted', async () => {
      const assistantTool = ASSISTANT_APPROVAL_REQUIRED_RUNTIME_NAMES[0]
      await expect(evaluate(makeCtx({ toolName: assistantTool }))).resolves.toBeUndefined()
      await expect(
        evaluate(makeCtx({ toolName: assistantTool, mountedServers: WITH_HOST_TOOLS }))
      ).resolves.toMatchObject({
        ruleId: 'mcp'
      })
    })
  })

  it.each([
    [CHERRY_MCP_SERVER.KNOWLEDGE, 'kb_manage'],
    [CHERRY_MCP_SERVER.WORKSPACE, 'config_update'],
    [CHERRY_MCP_SERVER.WORKSPACE, 'agent_create'],
    [CHERRY_MCP_SERVER.EXTENSIONS, 'mcp_events_watch']
  ] as const)('uses the same Full Access behavior for %s/%s', async (server, name) => {
    const toolName = buildRawMcpToolName(server, name)
    await expect(evaluate(makeCtx({ toolName, permissionMode: 'bypassPermissions' }))).resolves.toBeUndefined()
    await expect(evaluate(makeCtx({ toolName, permissionMode: 'auto' }))).resolves.toMatchObject({ effect: 'ask' })
  })

  describe.each([SESSION_CREATE_TOOL_NAME, SESSION_SEND_TOOL_NAME])('delegation approval: %s', (name) => {
    const toolName = buildRawMcpToolName(CHERRY_MCP_SERVER.WORKSPACE, name)

    it.each(['bypassPermissions'] as const)('does not ask in an interactive %s turn', async (permissionMode) => {
      await expect(evaluate(makeCtx({ toolName, permissionMode }))).resolves.toBeUndefined()
      await expect(evaluate(makeCtx({ toolName, permissionMode, isDisabled: () => true }))).resolves.toMatchObject({
        effect: 'deny',
        ruleId: 'disabled-tool'
      })
    })

    it.each(['default', 'acceptEdits', 'auto'] as const)('asks in %s', async (permissionMode) => {
      await expect(evaluate(makeCtx({ toolName, permissionMode }))).resolves.toMatchObject({ effect: 'ask' })
    })

    it.each(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const)(
      'denies unattended delegation in %s',
      async (permissionMode) => {
        for (const interaction of [
          HEADLESS,
          { ...HEADLESS, userResponse: 'stream' },
          { ...INTERACTIVE, userResponse: 'unavailable' }
        ] as const) {
          await expect(evaluate(makeCtx({ toolName, permissionMode, interaction }))).resolves.toMatchObject({
            effect: 'deny'
          })
        }
      }
    )
  })

  describe('user-data-sqlite-write', () => {
    it.each(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto'] as const)(
      'enforces a policy denial under %s',
      async (permissionMode) => {
        mocks.evaluateUserDataSqliteGuard.mockResolvedValue({
          ruleId: 'user-data-sqlite-write',
          reason: 'protected SQLite'
        })

        await expect(
          evaluate(makeCtx({ toolName: 'Write', permissionMode, input: { file_path: '/user-data/app.sqlite' } }))
        ).resolves.toEqual({
          effect: 'deny',
          ruleId: 'user-data-sqlite-write',
          reason: 'Access to SQLite files inside Cherry Studio user data is blocked.'
        })
        expect(mocks.evaluateUserDataSqliteGuard).toHaveBeenCalledWith(
          expect.objectContaining({ runtime: 'claude-code', toolName: 'Write' })
        )
      }
    )
  })

  describe('workspace-escape', () => {
    let root: string
    let cwd: string
    let agentDataPath: string

    beforeAll(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), 'guard-rules-'))
      cwd = path.join(root, 'workspace')
      agentDataPath = path.join(root, 'agent-data')
      await Promise.all([
        import('node:fs/promises').then((fsp) => fsp.mkdir(cwd)),
        import('node:fs/promises').then((fsp) => fsp.mkdir(agentDataPath))
      ])
    })

    afterAll(async () => {
      await rm(root, { recursive: true, force: true })
    })

    it('asks (soft) for a file-tool path outside the allowed roots', async () => {
      for (const toolName of ['Read', 'Edit', 'MultiEdit', 'Write'] as const) {
        const decision = await evaluate(
          makeCtx({ toolName, cwd, agentDataPath, input: { file_path: path.join(root, 'outside.txt') } })
        )
        expect(decision?.ruleId).toBe('workspace-escape')
        expect(decision?.effect).toBe('ask')
        expect(decision?.reason).toContain(cwd)
      }
    })

    it('stays silent for paths inside the workspace or agent data directory', async () => {
      await expect(
        evaluate(makeCtx({ toolName: 'Read', cwd, agentDataPath, input: { file_path: path.join(cwd, 'a.txt') } }))
      ).resolves.toBeUndefined()
      await expect(
        evaluate(makeCtx({ toolName: 'MultiEdit', cwd, agentDataPath, input: { file_path: path.join(cwd, 'a.txt') } }))
      ).resolves.toBeUndefined()
      await expect(
        evaluate(
          makeCtx({ toolName: 'Write', cwd, agentDataPath, input: { file_path: path.join(agentDataPath, 'b.txt') } })
        )
      ).resolves.toBeUndefined()
    })

    // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates a dangling file symlink without special permissions.
    it.skipIf(process.platform === 'win32')('asks for a dangling symlink that points outside', async () => {
      const link = path.join(cwd, 'dangling-file')
      await symlink(path.join(root, 'missing.txt'), link)
      const decision = await evaluate(makeCtx({ toolName: 'Write', cwd, agentDataPath, input: { file_path: link } }))
      expect(decision?.ruleId).toBe('workspace-escape')
    })

    it('asks for a new file below a dangling directory symlink that points outside', async () => {
      const link = path.join(cwd, 'dangling-dir')
      await symlink(path.join(root, 'missing-dir'), link, process.platform === 'win32' ? 'junction' : 'dir')
      const decision = await evaluate(
        makeCtx({ toolName: 'Write', cwd, agentDataPath, input: { file_path: path.join(link, 'new.txt') } })
      )
      expect(decision?.ruleId).toBe('workspace-escape')
    })

    it('is lifted by bypassPermissions (matches the pierced ask it replaces)', async () => {
      await expect(
        evaluate(
          makeCtx({
            toolName: 'Edit',
            cwd,
            agentDataPath,
            permissionMode: 'bypassPermissions',
            input: { file_path: path.join(root, 'outside.txt') }
          })
        )
      ).resolves.toBeUndefined()
    })

    it('does not gate Bash text', async () => {
      await expect(
        evaluate(makeCtx({ cwd, agentDataPath, input: { command: `cat ${path.join(root, 'outside.txt')}` } }))
      ).resolves.toBeUndefined()
    })
  })
})

describe('External MCP tool identity', () => {
  it.each(['default', 'bypassPermissions'] as const)(
    'ignores the local browser switch for an external browser tool in %s mode',
    async (permissionMode) => {
      const pref = application.get('PreferenceService')
      await pref.set('app.browser.agent_control.enabled', true)
      const context = makeCtx({
        toolName: 'mcp__browser__click',
        mountedServers: new Set(['browser']),
        permissionMode
      })
      expect(await evaluate(context)).toBeUndefined()
      await pref.set('app.browser.agent_control.enabled', false)
      expect(await evaluate(context)).toBeUndefined()
    }
  )
})

describe('readonly-event-turn guard', () => {
  it('blocks mutating and external tools even under bypassPermissions while allowing read-only and notify tools', async () => {
    const readonlyInteraction = { ...HEADLESS, readonlyEventTurn: true as const }

    for (const toolName of [
      'Bash',
      'Write',
      'Edit',
      'mcp__extensions__mcp_task_cancel',
      'mcp__extensions__mcp_events_unwatch',
      'mcp__external__mutate'
    ]) {
      const decision = await evaluate(
        makeCtx({
          toolName,
          permissionMode: 'bypassPermissions',
          interaction: readonlyInteraction
        })
      )
      expect(decision?.ruleId).toBe('readonly-event-turn')
      expect(decision?.effect).toBe('deny')
    }

    for (const allowedTool of ['Read', 'Glob', 'Grep', 'mcp__extensions__mcp_task_list', 'mcp__schedules__notify']) {
      await expect(
        evaluate(
          makeCtx({
            toolName: allowedTool,
            permissionMode: 'bypassPermissions',
            interaction: readonlyInteraction
          })
        )
      ).resolves.toBeUndefined()
    }
  })
})

describe('mounted MCP settings', () => {
  it('allows trusted reads in Plan but keeps auto-approved mutations blocked', async () => {
    mockBuiltinPlugins([], { 'builtin.knowledge': { tools: { mcp: { kb_manage: { autoApprove: true } } } } })
    for (const [server, name] of [
      [CHERRY_MCP_SERVER.KNOWLEDGE, 'kb_read'],
      [CHERRY_MCP_SERVER.WEB_SEARCH, 'web_search'],
      [CHERRY_MCP_SERVER.KNOWLEDGE, 'kb_manage']
    ] as const) {
      const toolName = buildRawMcpToolName(server, name)
      const result = await evaluate(makeCtx({ toolName, permissionMode: 'plan' }))
      if (name === 'kb_manage') expect(result?.effect).toBe('deny')
      else expect(result).toBeUndefined()
    }
  })

  it('uses the same choices for SDK discovery and invocation without approving undeclared names', async () => {
    mockBuiltinPlugins([], {
      'builtin.web-search': { tools: { mcp: { web_fetch: { autoApprove: false } } } },
      'builtin.knowledge': { tools: { mcp: { kb_manage: { autoApprove: true } } } },
      'builtin.workspace': { tools: { mcp: { session_send: { autoApprove: true } } } }
    })
    const entries = [
      [CHERRY_MCP_SERVER.KNOWLEDGE, 'kb_manage'],
      [CHERRY_MCP_SERVER.GEN_UI, 'render_ui'],
      [CHERRY_MCP_SERVER.WORKSPACE, 'session_rename'],
      [CHERRY_MCP_SERVER.WORKSPACE, 'session_send'],
      [CHERRY_MCP_SERVER.WEB_SEARCH, 'web_fetch']
    ] as const
    const auto = automaticMcpNames(new Set(entries.map(([server, name]) => buildRawMcpToolName(server, name))))
    for (const [server, name] of entries.slice(0, 4)) {
      const id = buildRawMcpToolName(server, name)
      expect(auto).toContain(id)
      expect(await evaluate(makeCtx({ toolName: id }))).toBeUndefined()
    }
    expect(auto).not.toContain('mcp__web-search__web_fetch')
    await expect(
      evaluate(
        makeCtx({
          toolName: 'mcp__workspace__session_send',
          permissionMode: 'bypassPermissions',
          interaction: HEADLESS
        })
      )
    ).resolves.toMatchObject({ effect: 'deny' })
    await expect(
      evaluate(
        makeCtx({ toolName: 'mcp__workspace__session_send', permissionMode: 'default', interaction: INTERACTIVE })
      )
    ).resolves.toBeUndefined()
    for (const name of ['mcp__workspace__future_mutator', 'mcp__app__navigate', 'mcp__weather__render_ui']) {
      expect(await evaluate(makeCtx({ toolName: name }))).toBeUndefined()
      expect(auto).not.toContain(name)
    }
  })
})
