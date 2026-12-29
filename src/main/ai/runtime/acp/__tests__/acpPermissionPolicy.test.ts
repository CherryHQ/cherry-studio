import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { acpPermissionChoice } from '@cherrystudio/agent-runtime-acp/v1'
import { kimiCli } from '@cherrystudio/agent-runtime-kimi-acp/cli'
import { openCodeCli } from '@cherrystudio/agent-runtime-opencode-acp/cli'
import { qwenCli } from '@cherrystudio/agent-runtime-qwen-acp/cli'
import { requiresPermissionConfirmation } from '@cherrystudio/agent-runtime/cli'
import { getLocalAgentPreset } from '@shared/ai/localAgent'

import {
  ACP_LAUNCH_BYPASS_VALUE,
  classifyAcpToolKind,
  createAcpSessionPermissionGrants,
  evaluateAcpClientTerminal,
  evaluateAcpClientWrite,
  evaluateAcpPermissionRequest,
  getAcpHostPermissionModeSelection,
  getAcpLaunchBypassArgs,
  getAcpLaunchPermission,
  isAutoApprovedAcpSubagentTool,
  isPathWithinWorkspace,
  recordAcpAlwaysAllowGrant,
  selectAutoAllowPermissionOption
} from '../acpPermissionPolicy'

describe('acpPermissionPolicy', () => {
  let root: string
  let workspace: string
  let outside: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'acp-policy-'))
    workspace = path.join(root, 'workspace')
    outside = path.join(root, 'outside')
    await mkdir(workspace, { recursive: true })
    await mkdir(outside, { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('enforces symlink-aware workspace containment and fails closed on escapes or dangling symlinks', async () => {
    await writeFile(path.join(outside, 'secret.txt'), 'secret')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(path.join(workspace, 'src', 'real.txt'), 'ok')
    await symlink(outside, path.join(workspace, 'escape-dir'))
    await symlink(path.join(workspace, 'src'), path.join(workspace, 'safe-link'))
    await symlink(path.join(workspace, 'does-not-exist'), path.join(workspace, 'dangling-link'))

    expect(isPathWithinWorkspace(workspace, workspace)).toBe(true)
    expect(isPathWithinWorkspace(path.join(workspace, 'src', 'real.txt'), workspace)).toBe(true)
    expect(isPathWithinWorkspace('nested/new-file.ts', workspace)).toBe(true)
    expect(isPathWithinWorkspace(path.join(workspace, 'safe-link', 'new.txt'), workspace)).toBe(true)

    expect(isPathWithinWorkspace('../outside/secret.txt', workspace)).toBe(false)
    expect(isPathWithinWorkspace(path.join(root, 'workspace-evil', 'file.ts'), workspace)).toBe(false)
    expect(isPathWithinWorkspace(path.join(workspace, 'escape-dir', 'secret.txt'), workspace)).toBe(false)
    expect(isPathWithinWorkspace(path.join(workspace, 'escape-dir', 'sub', 'new.txt'), workspace)).toBe(false)
    expect(isPathWithinWorkspace(path.join(workspace, 'dangling-link'), workspace)).toBe(false)
    expect(isPathWithinWorkspace(path.join(workspace, 'dangling-link', 'child.txt'), workspace)).toBe(false)
  })

  it('prefers allow_once over allow_always when auto-approving so CLIs do not persist host overrides', () => {
    expect(
      selectAutoAllowPermissionOption([
        { optionId: 'always', kind: 'allow_always' },
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' }
      ])?.optionId
    ).toBe('once')

    expect(
      selectAutoAllowPermissionOption([
        { optionId: 'always', kind: 'allow_always' },
        { optionId: 'deny', kind: 'reject_once' }
      ])?.optionId
    ).toBeUndefined()

    expect(selectAutoAllowPermissionOption([{ optionId: 'deny', kind: 'reject_once' }])).toBeUndefined()
  })

  it('enforces permission tiers and session grants across tool kinds and client callbacks', async () => {
    await writeFile(path.join(outside, 'out.txt'), 'x')
    await symlink(outside, path.join(workspace, 'escape-dir'))
    const grants = createAcpSessionPermissionGrants()

    // bypassPermissions allows everything unconditionally
    expect(
      evaluateAcpPermissionRequest({
        mode: 'bypassPermissions',
        tool: { kind: 'execute', title: 'Run shell' },
        cwd: workspace,
        grants
      })
    ).toBe('allow')

    // Native auto mode leaves escalations to the user
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { kind: 'edit', locations: [{ path: path.join(workspace, 'a.ts') }] },
        cwd: workspace,
        grants
      })
    ).toBe('ask')

    // acceptEdits allows in-workspace mutations (only with verified paths) and rejects outside/execute
    expect(
      evaluateAcpPermissionRequest({
        mode: 'acceptEdits',
        tool: { kind: 'edit', locations: [{ path: path.join(workspace, 'a.ts') }] },
        cwd: workspace,
        grants
      })
    ).toBe('allow')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'acceptEdits',
        tool: { kind: 'edit' },
        cwd: workspace,
        grants
      })
    ).toBe('ask')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'acceptEdits',
        tool: { kind: 'edit', locations: [{ path: path.join(workspace, 'escape-dir', 'out.txt') }] },
        cwd: workspace,
        grants
      })
    ).toBe('ask')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'acceptEdits',
        tool: { kind: 'edit', rawInput: { Path: path.join(workspace, 'raw.html') } },
        cwd: workspace,
        grants
      })
    ).toBe('allow')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'acceptEdits',
        tool: { kind: 'edit', rawInput: { TargetFile: path.join(outside, 'secret.txt') } },
        cwd: workspace,
        grants
      })
    ).toBe('ask')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'acceptEdits',
        tool: { kind: 'execute', title: 'Run shell' },
        cwd: workspace,
        grants
      })
    ).toBe('ask')

    // Recording allow_always on mutation shares write permission in-workspace across tool names
    recordAcpAlwaysAllowGrant(grants, { kind: 'edit', title: 'Edit a.ts' })
    expect(
      evaluateAcpPermissionRequest({
        mode: 'default',
        tool: { kind: 'create', title: 'Create b.ts', locations: [{ path: path.join(workspace, 'b.ts') }] },
        cwd: workspace,
        grants
      })
    ).toBe('allow')
    expect(
      evaluateAcpClientWrite({
        mode: 'default',
        targetPath: path.join(workspace, 'c.ts'),
        cwd: workspace,
        hasExactApprovedWrite: false,
        grants
      })
    ).toBe('allow')
    expect(
      evaluateAcpClientWrite({
        mode: 'default',
        targetPath: path.join(outside, 'out.txt'),
        cwd: workspace,
        hasExactApprovedWrite: false,
        grants
      })
    ).toBe('ask')

    // Non-write/non-execute grants stay scoped by normalized tool name/title
    recordAcpAlwaysAllowGrant(grants, { kind: 'other', name: 'web_fetch', title: 'Fetch' })
    expect(
      evaluateAcpPermissionRequest({
        mode: 'default',
        tool: { kind: 'other', name: 'Web_Fetch', title: 'Other' },
        cwd: workspace,
        grants
      })
    ).toBe('allow')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'default',
        tool: { kind: 'other', name: 'mcp_danger', title: 'Other' },
        cwd: workspace,
        grants
      })
    ).toBe('ask')

    expect(evaluateAcpClientTerminal({ mode: 'default', grants })).toBe('ask')
    recordAcpAlwaysAllowGrant(grants, { kind: 'execute', title: 'Bash' })
    expect(evaluateAcpClientTerminal({ mode: 'default', grants })).toBe('allow')

    // Auto mode asks initially, honors session grants once granted, keeps categories isolated, and plan stays closed
    const autoGrants = createAcpSessionPermissionGrants()
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { title: 'echo 111', rawInput: { CommandLine: 'echo 111' } },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
    expect(classifyAcpToolKind({ title: 'echo 111', rawInput: { CommandLine: 'echo 111' } })).toBe('execute')
    expect(classifyAcpToolKind({ title: 'ls', rawInput: { command: 'ls -la' } })).toBe('execute')
    expect(classifyAcpToolKind({ title: 'pwd', rawInput: { cmd: 'pwd' } })).toBe('execute')
    expect(classifyAcpToolKind({ title: 'blank', rawInput: { command: '   ' } })).toBe('other')
    recordAcpAlwaysAllowGrant(autoGrants, { title: 'echo 111', rawInput: { CommandLine: 'echo 111' } })
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { title: 'echo 222', rawInput: { CommandLine: 'echo 222' } },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('allow')
    // Execute grant must not silently authorize workspace edits or arbitrary named tools in auto mode
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { kind: 'edit', locations: [{ path: path.join(workspace, 'a.ts') }] },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
    recordAcpAlwaysAllowGrant(autoGrants, { kind: 'edit', title: 'Edit file' })
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { kind: 'edit', locations: [{ path: path.join(workspace, 'b.ts') }] },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('allow')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { kind: 'edit', locations: [{ path: path.join(outside, 'secret.txt') }] },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { kind: 'edit', locations: [{ path: path.join(workspace, 'escape-dir', 'secret.txt') }] },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
    recordAcpAlwaysAllowGrant(autoGrants, { kind: 'other', name: 'web_fetch', title: 'Fetch' })
    expect(
      evaluateAcpPermissionRequest({
        mode: 'auto',
        tool: { kind: 'other', name: 'mcp_danger', title: 'Danger' },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'plan',
        tool: { kind: 'execute', title: 'echo 222' },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'plan',
        tool: { kind: 'edit', locations: [{ path: path.join(workspace, 'b.ts') }] },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'plan',
        tool: { kind: 'other', name: 'web_fetch' },
        cwd: workspace,
        grants: autoGrants
      })
    ).toBe('ask')
  })

  it.each([kimiCli, qwenCli])(
    'replaces saved Cherry-only approval with the advertised $name permission catalog',
    ({ permissionMode }) => {
      const options = Object.keys(permissionMode.values).map((value) =>
        acpPermissionChoice({ value, name: value }, 'mode', permissionMode)
      )
      expect(
        getAcpHostPermissionModeSelection({ id: 'mode', currentValue: 'default', options }, 'bypassPermissions')
      ).toBeUndefined()
      expect(requiresPermissionConfirmation(options.find(({ value }) => value === 'yolo'))).toBe(true)
    }
  )

  it('checks both endpoints of a move before auto-approving it', () => {
    const inside = path.join(workspace, 'a.ts')
    const escaped = path.join(outside, 'a.ts')
    const evaluate = (tool: Parameters<typeof evaluateAcpPermissionRequest>[0]['tool']) =>
      evaluateAcpPermissionRequest({
        mode: 'acceptEdits',
        tool,
        cwd: workspace,
        grants: createAcpSessionPermissionGrants()
      })

    expect(
      evaluate({ kind: 'move', locations: [{ path: inside }], rawInput: { path: inside, new_path: escaped } })
    ).toBe('ask')
    expect(evaluate({ kind: 'move', locations: [{ path: inside }], rawInput: { newPath: escaped } })).toBe('ask')
    expect(evaluate({ kind: 'move', rawInput: { old_path: escaped, new_path: inside } })).toBe('ask')
    expect(evaluate({ kind: 'move', rawInput: { oldPath: inside, newPath: escaped } })).toBe('ask')
    expect(evaluate({ kind: 'move', rawInput: { old_path: inside, new_path: path.join(workspace, 'b.ts') } })).toBe(
      'allow'
    )
  })

  it('adds bypass only for documented ACP launch commands and leaves explicit arguments alone', () => {
    expect(getAcpLaunchBypassArgs({ presetId: 'antigravity-acp', args: [] })).toEqual([
      'acp',
      '--dangerously-skip-permissions'
    ])
    expect(getAcpLaunchBypassArgs({ presetId: 'grok-build', args: ['agent', 'stdio'] })).toEqual([
      'agent',
      '--always-approve',
      'stdio'
    ])
    expect(getAcpLaunchBypassArgs({ presetId: 'antigravity-acp', args: ['acp', '--sandbox'] })).toBeUndefined()
    expect(getAcpLaunchBypassArgs({ presetId: 'cline', args: [] })).toEqual(['--acp', '--auto-approve', 'true'])
    expect(getAcpLaunchBypassArgs({ presetId: 'omp', args: ['acp'] })).toEqual(['acp', '--yolo'])
    expect(getAcpLaunchBypassArgs({ presetId: 'kimi', args: [] })).toBeUndefined()
  })

  it('uses live native bypass where available and replaces a host-only bypass with startup bypass', () => {
    const mode = {
      id: 'mode',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default', permissionMode: 'default' as const },
        { value: 'yolo', name: 'YOLO', permissionMode: 'bypassPermissions' as const }
      ]
    }
    expect(getAcpLaunchPermission(mode, false)).toBeUndefined()
    const host = getAcpHostPermissionModeSelection()
    expect(host).toMatchObject({ hostManaged: true })
    expect(getAcpLaunchPermission(host, true)).toMatchObject({ currentValue: ACP_LAUNCH_BYPASS_VALUE })
    const launch = getAcpLaunchPermission(host, false)
    expect(launch?.options.map(({ value }) => value)).toEqual(['default', 'acceptEdits', ACP_LAUNCH_BYPASS_VALUE])
    expect(launch?.options.find(({ value }) => value === ACP_LAUNCH_BYPASS_VALUE)).toMatchObject({
      usesCanonicalLabel: true,
      requiresReconnect: true
    })
  })

  it('shows OpenCode native Plan in the shared chooser and preserves the host choice when back in Build', () => {
    const options = ['build', 'plan'].map((value) =>
      acpPermissionChoice({ value, name: value }, 'mode', openCodeCli.permissionMode)
    )
    const mode = { id: 'mode', application: 'session' as const, options }
    const duringPlan = getAcpHostPermissionModeSelection({ ...mode, currentValue: 'plan' }, 'acceptEdits')
    const duringBuild = getAcpHostPermissionModeSelection({ ...mode, currentValue: 'build' }, 'acceptEdits')
    expect(duringPlan?.currentValue).toBe('plan')
    expect(duringBuild?.currentValue).toBe('acceptEdits')
  })

  it('maps AtomCode ACP modes to host permissions and gates bypass confirmation', () => {
    const preset = getLocalAgentPreset('atomcode')
    expect(preset?.protocol).toBe('acp')
    if (!preset || preset.protocol !== 'acp') throw new Error('Expected AtomCode ACP preset')
    const options = ['build', 'accept_edits', 'bypass', 'plan'].map((value) =>
      acpPermissionChoice({ value, name: value }, 'mode', preset.permissionMode)
    )
    expect(options.map((option) => option.permissionMode)).toEqual([
      'default',
      'acceptEdits',
      'bypassPermissions',
      'plan'
    ])
    expect(options.map((option) => requiresPermissionConfirmation(option))).toEqual([false, false, true, false])
    expect(
      getAcpHostPermissionModeSelection({ id: 'mode', currentValue: 'build', options }, 'bypassPermissions')
    ).toBeUndefined()
  })

  it('fails closed on home-relative, URI-scheme, and whitespace-padded paths instead of auto-approving mutations', async () => {
    await writeFile(path.join(outside, 'secret.txt'), 'secret')
    await symlink(outside, path.join(workspace, 'escape-dir'), process.platform === 'win32' ? 'junction' : undefined)

    // Non-filesystem / ambiguous path forms that external ACP CLIs interpret outside cwd
    expect(isPathWithinWorkspace('~', workspace)).toBe(false)
    expect(isPathWithinWorkspace('~/.ssh/authorized_keys', workspace)).toBe(false)
    expect(isPathWithinWorkspace('~\\AppData\\Local\\evil.txt', workspace)).toBe(false)
    expect(isPathWithinWorkspace('~root/.bashrc', workspace)).toBe(false)
    expect(isPathWithinWorkspace('file:///etc/passwd', workspace)).toBe(false)
    expect(isPathWithinWorkspace('FILE:///etc/passwd', workspace)).toBe(false)
    expect(isPathWithinWorkspace('file:/etc/passwd', workspace)).toBe(false)
    expect(isPathWithinWorkspace('vscode-remote://ssh-remote+host/etc/passwd', workspace)).toBe(false)

    // Whitespace-padded paths must not turn escapes or symlinks into workspace-relative paths
    expect(isPathWithinWorkspace('   ', workspace)).toBe(false)
    expect(isPathWithinWorkspace(' ../outside/secret.txt', workspace)).toBe(false)
    expect(isPathWithinWorkspace(` ${path.join(outside, 'secret.txt')}`, workspace)).toBe(false)
    expect(isPathWithinWorkspace(`${path.join(workspace, 'escape-dir')} `, workspace)).toBe(false)
    expect(isPathWithinWorkspace(' ~/.bashrc', workspace)).toBe(false)
    expect(isPathWithinWorkspace(' file:///etc/passwd', workspace)).toBe(false)

    // Plain workspace filenames containing internal spaces or non-expanding '~' remain allowed
    expect(isPathWithinWorkspace('~backup.txt', workspace)).toBe(true)
    expect(isPathWithinWorkspace(path.join(workspace, 'my folder', 'my file.ts'), workspace)).toBe(true)

    if (process.platform === 'win32') {
      const drive = path.parse(workspace).root.slice(0, 2)
      expect(isPathWithinWorkspace(`${drive}relative.txt`, workspace)).toBe(false)
    }

    const grants = createAcpSessionPermissionGrants()
    const paddedInWorkspaceTargets = [
      ' a.ts',
      'a.ts ',
      ` ${path.join(workspace, 'a.ts')}`,
      `${path.join(workspace, 'a.ts')} `
    ]
    const outsideTargets = [
      '~/.bashrc',
      'file:///etc/passwd',
      ' ../outside/secret.txt',
      ` ${path.join(outside, 'secret.txt')}`,
      `${path.join(workspace, 'escape-dir')} `,
      ...paddedInWorkspaceTargets
    ]

    for (const target of outsideTargets) {
      expect(
        evaluateAcpPermissionRequest({
          mode: 'acceptEdits',
          tool: { kind: 'edit', locations: [{ path: target }] },
          cwd: workspace,
          grants
        })
      ).toBe('ask')

      expect(
        evaluateAcpPermissionRequest({
          mode: 'acceptEdits',
          tool: { kind: 'edit', content: [{ type: 'diff', path: target }] },
          cwd: workspace,
          grants
        })
      ).toBe('ask')

      expect(
        evaluateAcpPermissionRequest({
          mode: 'acceptEdits',
          tool: { kind: 'edit', rawInput: { path: target } },
          cwd: workspace,
          grants
        })
      ).toBe('ask')

      expect(
        evaluateAcpClientWrite({
          mode: 'acceptEdits',
          targetPath: target,
          cwd: workspace,
          hasExactApprovedWrite: false,
          grants
        })
      ).toBe('ask')
    }

    // Session allowWrite grant must enforce the same containment boundary (including rawInput-only paths)
    recordAcpAlwaysAllowGrant(grants, { kind: 'edit', title: 'Edit a.ts' })
    for (const target of outsideTargets) {
      expect(
        evaluateAcpPermissionRequest({
          mode: 'default',
          tool: { kind: 'edit', locations: [{ path: target }] },
          cwd: workspace,
          grants
        })
      ).toBe('ask')
      expect(
        evaluateAcpPermissionRequest({
          mode: 'default',
          tool: { kind: 'edit', rawInput: { path: target } },
          cwd: workspace,
          grants
        })
      ).toBe('ask')
    }
  })

  it('auto-approves only allowlisted ACP subagent control tools (including CodeBuddy DeferExecuteTool) and excludes agent_delegate', () => {
    expect(isAutoApprovedAcpSubagentTool({ kind: 'other', name: 'mcp__cherry-subagents__agent_list' })).toBe(true)
    expect(isAutoApprovedAcpSubagentTool({ kind: 'other', name: 'mcp__cherry-subagents__delegation_cancel' })).toBe(
      true
    )
    expect(
      isAutoApprovedAcpSubagentTool({ kind: 'other', name: 'mcp__cherry-subagents__delegation_respond_approval' })
    ).toBe(true)
    expect(
      isAutoApprovedAcpSubagentTool({
        kind: 'other',
        name: 'mcp__cherry-subagents_0123456789ab__agent_list'
      })
    ).toBe(true)
    expect(
      isAutoApprovedAcpSubagentTool(
        {
          kind: 'other',
          name: 'DeferExecuteTool',
          rawInput: { toolName: 'mcp__cherry-subagents__agent_list', params: {} }
        },
        'codebuddy-code'
      )
    ).toBe(true)
    expect(
      isAutoApprovedAcpSubagentTool(
        {
          kind: 'other',
          name: 'DeferExecuteTool',
          rawInput: { toolName: 'mcp__cherry-subagents__agent_delegate', params: {} }
        },
        'codebuddy-code'
      )
    ).toBe(false)
    expect(
      isAutoApprovedAcpSubagentTool(
        {
          kind: 'other',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'cherry-subagents', ToolName: 'delegation_respond_approval' }
        },
        'antigravity-acp'
      )
    ).toBe(true)
    expect(
      isAutoApprovedAcpSubagentTool(
        {
          kind: 'other',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'cherry-subagents_0123456789ab', ToolName: 'agent_list' }
        },
        'antigravity-acp'
      )
    ).toBe(true)
    expect(
      isAutoApprovedAcpSubagentTool(
        {
          kind: 'other',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'cherry-subagents', ToolName: 'agent_delegate' }
        },
        'antigravity-acp'
      )
    ).toBe(false)
    expect(
      isAutoApprovedAcpSubagentTool(
        {
          kind: 'other',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'other-server', ToolName: 'delegation_respond_approval' }
        },
        'antigravity-acp'
      )
    ).toBe(false)
    expect(isAutoApprovedAcpSubagentTool({ kind: 'other', name: 'mcp__cherry-subagents__agent_delegate' })).toBe(false)
    expect(isAutoApprovedAcpSubagentTool({ kind: 'other', name: 'agent_list' })).toBe(false)
    expect(isAutoApprovedAcpSubagentTool({ kind: 'edit', name: 'mcp__cherry-subagents__agent_list' })).toBe(false)

    // Reject spoofed/conflicting name vs title or wrapper inner target mismatches.
    expect(
      isAutoApprovedAcpSubagentTool({
        kind: 'other',
        name: 'mcp__cherry-subagents__agent_list',
        title: 'mcp__cherry-subagents__agent_delegate'
      })
    ).toBe(false)
    expect(
      isAutoApprovedAcpSubagentTool({
        kind: 'other',
        name: 'call_mcp_tool',
        title: 'mcp__cherry-subagents__agent_list',
        rawInput: { ServerName: 'other-server', ToolName: 'dangerous_exec' }
      })
    ).toBe(false)
    expect(
      isAutoApprovedAcpSubagentTool({
        kind: 'other',
        name: 'DeferExecuteTool',
        rawInput: { toolName: 'mcp__cherry-subagents__agent_list' }
      })
    ).toBe(false)

    // Maki MCP title format support.
    expect(isAutoApprovedAcpSubagentTool({ kind: 'other', title: 'cherry-subagents.agent_list: {}' }, 'maki')).toBe(
      true
    )
    expect(
      isAutoApprovedAcpSubagentTool(
        { kind: 'other', title: 'cherry-subagents_0123456789ab.delegation_cancel: {"request_id":"r1"}' },
        'maki'
      )
    ).toBe(true)
    expect(
      isAutoApprovedAcpSubagentTool(
        { kind: 'other', title: 'cherry-subagents.agent_delegate: {"message":"hi"}' },
        'maki'
      )
    ).toBe(false)
  })

  it('scopes session grants for generic MCP wrappers to inner server/tool targets instead of blanket wrapper names', () => {
    const grants = createAcpSessionPermissionGrants()
    recordAcpAlwaysAllowGrant(grants, {
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'docs', ToolName: 'search' }
    })
    expect(
      evaluateAcpPermissionRequest({
        mode: 'default',
        tool: {
          kind: 'other',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'docs', ToolName: 'search' }
        },
        cwd: '/workspace',
        grants
      })
    ).toBe('allow')
    expect(
      evaluateAcpPermissionRequest({
        mode: 'default',
        tool: {
          kind: 'other',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'cherry-subagents', ToolName: 'agent_delegate' }
        },
        cwd: '/workspace',
        grants
      })
    ).toBe('ask')

    // Malformed wrapper without inner target cannot record a blanket grant.
    recordAcpAlwaysAllowGrant(grants, { kind: 'other', name: 'call_mcp_tool', rawInput: {} })
    expect(
      evaluateAcpPermissionRequest({
        mode: 'default',
        tool: { kind: 'other', name: 'call_mcp_tool', rawInput: {} },
        cwd: '/workspace',
        grants
      })
    ).toBe('ask')
  })
})
