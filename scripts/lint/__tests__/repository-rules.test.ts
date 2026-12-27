import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

it('rejects a cycle through a literal dynamic import in the renderer', () => {
  const a = 'src/renderer/utils/cycle/a.js'
  const b = 'src/renderer/utils/cycle/b.js'
  const files = {
    [a]: "export const value = 1; export const load = () => import('./b.js')",
    [b]: "import { value } from './a.js'; export const result = value + 1"
  }

  const cycle = lintSources(files, { denyWarnings: true })
  expect(cycle.status).toBe(1)
  expect(cycle.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ filename: a, message: expect.stringMatching(/dependency cycle/i) })
    ])
  )

  const acyclic = lintSources({ ...files, [b]: 'export const result = 2' }, { denyWarnings: true })
  expect(acyclic.status).toBe(0)
  expect(acyclic.diagnostics).toEqual([])
})

it('follows dynamic cycles through TypeScript modules and ignores type-only edges', () => {
  const a = 'src/renderer/utils/cycle/a.ts'
  const b = 'src/renderer/utils/cycle/b.ts'
  const c = 'src/renderer/utils/cycle/c.ts'
  const files = {
    [a]: "export const value: number = 1\nexport const load = (): Promise<unknown> => import('./b')",
    [b]: "// b\nimport { next } from './c'\nexport const label: `b-${string}` = `b-${next}`",
    [c]: "import { value } from './a'\nexport const next: number = value + 1"
  }

  const cycle = lintSources(files, { denyWarnings: true })
  expect(cycle.status).toBe(1)
  expect(cycle.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ filename: a, message: expect.stringMatching(/dependency cycle via "\.\/c:2"/i) })
    ])
  )

  const typeOnly = lintSources(
    { ...files, [c]: "import type { value } from './a'\nexport const next: typeof value = 2" },
    { denyWarnings: true }
  )
  expect(typeOnly.status).toBe(0)
  expect(typeOnly.diagnostics).toEqual([])
})

it('rejects the lint-only classic TypeScript compiler in tooling, package tests, and plugins', () => {
  const banned = {
    'scripts/probe.ts': "import ts from 'typescript'\nexport const version = ts.version",
    'packages/plugin-sdk/tests/probe.test.ts': "import { version } from 'typescript'\nexport const current = version",
    'plugins/demo/src/server/probe.ts': "export { version } from 'typescript/lib/typescript'"
  }
  const allowed = {
    'scripts/native.ts': "import { API } from '@typescript/native/sync'\nexport const api = API",
    'scripts/highlight.ts': "export const load = () => import('@shikijs/langs/typescript')"
  }

  const { diagnostics } = lintSources({ ...banned, ...allowed })
  const classic = diagnostics.filter(
    (d) => d.ruleId === 'eslint/no-restricted-imports' && /^'typescript(?:\/[^']*)?' import/.test(d.message)
  )
  expect(classic.map((d) => d.filename).sort()).toEqual(Object.keys(banned).sort())
})

it('enforces the architecture rules from the unified Oxlint config', () => {
  const files = {
    'src/renderer/pages/first/feature.ts': "export { value } from '../second/feature'",
    'src/renderer/pages/second/feature.ts': 'export const value = 1',
    'src/renderer/hooks/probe.ts': "export { value } from '../pages/second/feature'",
    'src/renderer/services/topic/index.ts': "export { value } from './internals'",
    'src/renderer/services/topic/internals.ts': 'export const value = 1',
    'src/renderer/hooks/allowed.ts': "export { value } from '../services/topic'",
    'src/renderer/hooks/forbidden.ts': "export { value } from '../services/topic/internals'",
    'src/main/data/services/ModelService.ts':
      'declare const db: { getDb(): unknown }; export function writeTx() { return db.getDb() }',
    'src/main/data/db/seeding/seeders/probe.ts':
      'declare const row: { onConflictDoUpdate(): unknown }; export const result = row.onConflictDoUpdate()'
  }

  const { diagnostics, status } = lintSources(files, {
    denyWarnings: true,
    env: { ...process.env, CI: '', RENDERER_PAGE_SIBLING_ERROR: '' }
  })
  expect(status).toBe(1)
  expect(diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ filename: 'src/renderer/pages/first/feature.ts', severity: 'warning' }),
      expect.objectContaining({ filename: 'src/renderer/hooks/probe.ts', severity: 'error' }),
      expect.objectContaining({ filename: 'src/renderer/hooks/forbidden.ts', severity: 'error' }),
      expect.objectContaining({
        filename: 'src/main/data/services/ModelService.ts',
        code: 'tx-boundary(no-ambient-db-in-tx)',
        severity: 'error'
      }),
      expect.objectContaining({
        filename: 'src/main/data/db/seeding/seeders/probe.ts',
        code: 'syntax(no-restricted-syntax)',
        severity: 'warning'
      })
    ])
  )
  expect(diagnostics.some(({ filename }) => filename === 'src/renderer/hooks/allowed.ts')).toBe(false)
})

it('rejects a repository warning on its own with --deny-warnings', () => {
  const files = {
    'src/renderer/pages/first/feature.ts': "export { value } from '../second/feature'",
    'src/renderer/pages/second/feature.ts': 'export const value = 1'
  }
  const { diagnostics, status } = lintSources(files, {
    denyWarnings: true,
    env: { ...process.env, CI: '', RENDERER_PAGE_SIBLING_ERROR: '' }
  })
  expect(status).toBe(1)
  expect(diagnostics).toMatchObject([{ filename: 'src/renderer/pages/first/feature.ts', severity: 'warning' }])
})

it('enforces shadcn/no-restyle vertical alignment guardrails on Checkbox, RadioGroupItem, ControlRow, and ControlSlot', () => {
  const probeFile = 'src/renderer/components/RestyleProbe.tsx'
  const bad = lintSources(
    {
      [probeFile]: [
        "import { Checkbox, ControlRow, ControlSlot, RadioGroupItem } from '@cherrystudio/ui'",
        'export const BadOffsetCheckbox = () => <Checkbox className="mt-0.5" />',
        'export const BadTranslateRadio = () => <RadioGroupItem value="a" className="-translate-y-px" />',
        'export const BadSelfCheckbox = () => <Checkbox className="self-start" />',
        'export const BadControlRow = () => <ControlRow className="items-center" control={<Checkbox />}>Label</ControlRow>',
        'export const BadControlSlot = () => <ControlSlot className="h-5"><Checkbox /></ControlSlot>'
      ].join('\n')
    },
    { denyWarnings: true }
  )

  expect(bad.status).toBe(1)
  expect(bad.diagnostics).toHaveLength(5)
  expect(bad.diagnostics.map((d) => ({ line: d.line, ruleId: d.ruleId, severity: d.severity }))).toEqual([
    { line: 2, ruleId: 'shadcn/no-restyle', severity: 'error' },
    { line: 3, ruleId: 'shadcn/no-restyle', severity: 'error' },
    { line: 4, ruleId: 'shadcn/no-restyle', severity: 'error' },
    { line: 5, ruleId: 'shadcn/no-restyle', severity: 'error' },
    { line: 6, ruleId: 'shadcn/no-restyle', severity: 'error' }
  ])

  const good = lintSources(
    {
      [probeFile]: [
        "import { Checkbox, ControlRow, ControlSlot, RadioGroupItem } from '@cherrystudio/ui'",
        'export const GoodControlRow = () => (',
        '  <ControlRow className="gap-3 text-xs leading-relaxed" control={<Checkbox size="sm" />}>',
        '    <span>Label</span>',
        '  </ControlRow>',
        ')',
        'export const GoodControlSlot = () => <ControlSlot className="text-muted-foreground"><Checkbox /></ControlSlot>',
        'export const GoodHorizontalMargin = () => <Checkbox className="ml-1" />',
        'export const GoodPositioned = () => <Checkbox className="absolute top-0 right-0" />',
        'export const GoodSrOnlyRadio = () => <RadioGroupItem value="a" className="sr-only" />'
      ].join('\n')
    },
    { denyWarnings: true }
  )

  expect(good.status).toBe(0)
  expect(good.diagnostics).toEqual([])
})

it('rejects direct agentWorkspaceService.findOrCreateByPath calls outside AgentWorkspaceStorageService', () => {
  const forbiddenFile = 'src/main/services/probe/directWorkspace.ts'
  const allowedFile = 'src/main/ai/agents/AgentWorkspaceStorageService.ts'
  const callSource =
    'declare const agentWorkspaceService: { findOrCreateByPathTx(tx: unknown, p: string): void }; export function f(tx: unknown) { agentWorkspaceService.findOrCreateByPathTx(tx, "/tmp/x") }'

  const bad = lintSources({ [forbiddenFile]: callSource }, { denyWarnings: true })
  expect(bad.status).toBe(1)
  expect(bad.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        filename: forbiddenFile,
        code: 'syntax(no-direct-workspace-registration)',
        severity: 'error'
      })
    ])
  )

  const good = lintSources({ [allowedFile]: callSource }, { denyWarnings: true })
  expect(good.status).toBe(0)
  expect(good.diagnostics).toEqual([])
})

it('keeps MCP settings, tool origins and fixed consent outside approval adapters', () => {
  const runtime = 'src/main/ai/runtime/piDurable/probe.ts'
  const core = 'src/main/ai/toolApproval/toolDecision.ts'
  const tool = 'src/main/ai/tools/adapters/aiSdk/builtin/probe.ts'
  const invalid = lintSources({
    [runtime]: `
      import { mcpToolService as settings } from '@data/services/McpToolService'
      export const enabled = settings.resolve().autoApprove
      export const stale = settings['autoApprove']
      export const gate = (access: any) => !access.external
      export const allow = (tool: any) => tool.approval === 'auto'
      export const ask = (tool: any) => 'prompt' === tool.approval
    `,
    [core]: 'export const decide = (access: any) => !access.external',
    [tool]: 'export const tool = { needsApproval: true }'
  })
  expect(
    invalid.diagnostics
      .filter((d) => d.message.startsWith('MCP '))
      .map((d) => d.filename)
      .sort()
  ).toEqual([runtime, runtime, runtime, runtime, runtime, runtime, core, tool].sort())
  expect(
    lintSources({
      [runtime]: 'export const run = (decision: string) => decision === "allow"',
      [core]: 'export const decide = (access: {approval:string}) => access.approval',
      [tool]: 'export const tool = (ask: boolean) => ({ needsApproval: ask })'
    }).status
  ).toBe(0)
})

it('keeps private MCP decisions, data and dispatch out of runtime adapters and re-exports', () => {
  const root = 'src/main/ai'
  const cases = {
    [root + '/runtime/newDriver/response.ts']:
      "import {bindChatApprovals as grant} from '@main/ai/toolApproval/chatGate'; export {grant}",
    [root + '/runtime/newDriver/namespace.ts']:
      "import * as api from '@main/ai/toolApproval/claudeGate'; export { api }",
    [root + '/runtime/newDriver/host.ts']: "export {waitForMcpApproval} from '@main/ai/toolApproval/mcpApproval'",
    [root + '/runtime/newDriver/alias.ts']:
      "import { authorizeTool as allow } from '@main/ai/toolApproval/toolDecision'; export { allow }",
    [root + '/runtime/newDriver/dynamic.ts']: "export const load = () => import('../../toolApproval/mcpAccess')",
    [root + '/runtime/newDriver/dispatch.ts']: "export * from '@main/ai/mcp/McpRuntimeService'",
    [root + '/runtime/newDriver/settings.ts']: "export const get = (app:any) => app.get('McpToolService')",
    [root + '/runtime/newDriver/local.ts']:
      "export const run = (c:any) => {const {approval}=c;return approval==='auto'}",
    [root + '/runtime/newDriver/raw.ts']: "export const send = (app:any) => app.get('McpRuntimeService').callTool({})",
    [root + '/tools/adapters/helper.ts']:
      "export const send = (app:any) => app.getExisting('McpTaskService')?.callToolWithTaskSupport({})",
    [root + '/runtime/newDriver/setting.ts']:
      "export const read = (c:any) => {const {approval: choice}=c;return choice==='auto'}",
    ['src/main/services/indirect.ts']: "export * from '../ai/toolApproval/mcpAccess'",
    ['packages/agent-runtime-pi-durable/src/backdoor.ts']:
      "export type { McpAccess } from '../../../src/main/ai/toolApproval/toolDecision'",
    ['src/main/services/hidden.ts']: "export {authorizeTool as policy} from '@main/ai/toolApproval/toolDecision'"
  }
  const result = lintSources(cases)
  expect(
    [...new Set(result.diagnostics.filter((d) => d.message.startsWith('MCP ')).map((d) => d.filename))].sort()
  ).toEqual(Object.keys(cases).sort())
  const good = lintSources({
    [root + '/runtime/aiSdk/params/buildAgentParams.ts']:
      "import {bindChatApprovals} from '@main/ai/toolApproval/chatGate'; export const run = ()=>bindChatApprovals()",
    [root + '/toolApproval/chatGate.ts']:
      "import {authorizeTool} from './toolDecision'; export const run = authorizeTool()",
    [root + '/runtime/newDriver/protocol.ts']:
      "export const map = (decision: string) => decision === 'ask' ? 'prompt' : decision",
    [root + '/runtime/piDurable/durableMcp.ts']:
      "export const release = (app:any) => app.get('McpTaskService').releaseInMemoryClient()"
  })
  expect(good.diagnostics).toEqual([])
})

it('keeps native approval decision, inspection, and guard helpers private to their owners', () => {
  const cases = {
    'src/main/ai/runtime/newDriver/native.ts':
      "import { authorizeNativeTool } from '@main/ai/toolApproval/nativeDecision'; export { authorizeNativeTool }",
    'src/main/ai/runtime/newDriver/inspect.ts':
      "import { inspectShellCommand } from '@main/ai/toolApproval/nativeInspection'; export { inspectShellCommand }",
    'src/main/ai/runtime/newDriver/path.ts':
      "import { isPathWithinAllowedRoots } from '@main/ai/toolApproval/pathContainment'; export { isPathWithinAllowedRoots }",
    'src/main/ai/runtime/newDriver/deps.ts':
      "import { detectGlobalInstall } from '@main/ai/toolApproval/dependencyGuard'; export { detectGlobalInstall }",
    'src/main/ai/runtime/newDriver/sqlite.ts':
      "import { evaluateUserDataSqliteGuard } from '@main/ai/toolApproval/userDataSqliteGuard'; export { evaluateUserDataSqliteGuard }",
    'src/main/ai/runtime/newDriver/cmd.ts':
      "import { checkCommand } from '@main/ai/toolApproval/commandPolicy'; export { checkCommand }",
    'src/main/ai/toolApproval/nativeDecision.ts': 'export const bad = (facts: any) => facts.toolName'
  }
  const result = lintSources(cases)
  expect(
    [
      ...new Set(
        result.diagnostics
          .filter((d) => d.message.startsWith('MCP ') || d.message.startsWith('Native '))
          .map((d) => d.filename)
      )
    ].sort()
  ).toEqual(Object.keys(cases).sort())

  const good = lintSources({
    'src/main/ai/runtime/claudeCode/guardRules.ts':
      "import { isPathWithinAllowedRoots } from '@main/ai/toolApproval/pathContainment'; import { checkCommand } from '@main/ai/toolApproval/commandPolicy'; export { isPathWithinAllowedRoots, checkCommand }",
    'src/main/ai/runtime/acp/acpPermissionPolicy.ts':
      "import { isPathWithinRootSync } from '@main/ai/toolApproval/pathContainment'; export { isPathWithinRootSync }",
    'src/main/ai/agents/builtin/assistantCommandSafety.ts':
      "import { resolveInvocationCommands } from '@main/ai/toolApproval/commandPolicy'; export { resolveInvocationCommands }",
    'src/main/ai/toolApproval/nativeDecision.ts': 'export const ok = (facts: { category: string }) => facts.category'
  })
  expect(good.diagnostics).toEqual([])
})
