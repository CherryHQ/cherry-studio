import { describe, expect, it } from 'vitest'

import { SESSION_CREATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import {
  CRON_TOOL_NAME,
  GENERATE_IMAGE_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  REPORT_ARTIFACTS_TOOL_NAME,
  TO_MARKDOWN_TOOL_NAME
} from '@shared/ai/builtinTools'
import { CHERRY_CUSTOM_TOOL_TYPE } from '@shared/ai/tools/cherryToolIdentity'

import type { ToolCallView } from '../../model/toolCallView'
import { canRenderToolCall, resolveToolRoute } from '../resolveToolRoute'

function makeView(
  overrides: Partial<ToolCallView> & {
    wireName?: string
    displayName?: string
    toolType?: ToolCallView['identity']['toolType']
    mcp?: ToolCallView['identity']['mcp']
  } = {}
): ToolCallView {
  const { wireName = 'Read', displayName, toolType = 'provider', mcp, ...rest } = overrides
  return {
    id: 'call-1',
    identity: {
      toolCallId: 'call-1',
      wireName,
      displayName: displayName ?? wireName,
      toolType: mcp ? 'mcp' : toolType,
      ...(mcp ? { mcp } : {})
    },
    input: {},
    execution: { phase: 'done', output: { storage: 'inline', raw: 'ok', isError: false } },
    turnEnded: false,
    ...rest
  }
}

describe('resolveToolRoute', () => {
  it('routes GenUI calls and marks report_artifacts as hidden standalone placement (including cherry_tools)', () => {
    const genUi = makeView({
      wireName: 'mcp__cherry-tools__render_ui',
      mcp: { serverId: 'cherry-tools', serverName: 'cherry-tools', toolName: 'render_ui' }
    })
    expect(resolveToolRoute(genUi)).toEqual({ kind: 'gen-ui', placement: 'timeline' })
    expect(canRenderToolCall(genUi)).toBe(true)

    const reportArtifacts = makeView({
      wireName: `mcp__cherry_tools__${REPORT_ARTIFACTS_TOOL_NAME}`,
      mcp: { serverId: 'cherry_tools', serverName: 'cherry-tools', toolName: REPORT_ARTIFACTS_TOOL_NAME }
    })
    expect(resolveToolRoute(reportArtifacts)).toEqual({ kind: 'report-artifacts', placement: 'hidden' })
    expect(canRenderToolCall(reportArtifacts)).toBe(false)
  })

  it('routes Agent/Task and canonical subagent calls to subtask placement', () => {
    const task = makeView({ wireName: 'Task' })
    expect(resolveToolRoute(task)).toEqual({ kind: 'agent-tool', placement: 'subtask' })
    expect(canRenderToolCall(task)).toBe(true)

    const canonicalSubagent = makeView({
      wireName: 'dispatch_subagent',
      canonical: { kind: 'subagent', title: 'Explore', prompt: 'Check types' }
    })
    expect(resolveToolRoute(canonicalSubagent)).toEqual({ kind: 'agent-tool', placement: 'subtask' })
  })

  it('routes navigate to inline-card only when done with a valid navigate payload, else mcp-fallback', () => {
    const runningNavigate = makeView({
      wireName: 'mcp__assistant__navigate',
      mcp: { serverId: 'assistant', serverName: 'assistant', toolName: 'navigate' },
      input: { path: '/settings/model' },
      execution: { phase: 'running' }
    })
    expect(resolveToolRoute(runningNavigate)).toEqual({ kind: 'mcp-fallback', placement: 'timeline' })

    const doneNavigate = makeView({
      wireName: 'mcp__assistant__navigate',
      mcp: { serverId: 'assistant', serverName: 'assistant', toolName: 'navigate' },
      input: { path: '/settings/model' },
      execution: {
        phase: 'done',
        output: { storage: 'inline', raw: 'Navigate link created: /settings/model', isError: false }
      }
    })
    expect(resolveToolRoute(doneNavigate)).toEqual({ kind: 'navigate-card', placement: 'inline-card' })
  })

  it('routes diagnostic-report, resource-identity, agent-config, scheduled-task, and channel-auth-qr cleanly', () => {
    const diagnostic = makeView({
      wireName: 'mcp__assistant__prepare_diagnostic_report',
      mcp: { serverId: 'assistant', serverName: 'assistant', toolName: 'prepare_diagnostic_report' },
      execution: {
        phase: 'done',
        output: {
          storage: 'inline',
          raw: { ok: true, description: 'Draft ready' },
          isError: false
        }
      }
    })
    expect(resolveToolRoute(diagnostic)).toEqual({ kind: 'diagnostic-report-card', placement: 'inline-card' })

    const agentConfigPending = makeView({
      wireName: 'mcp__assistant__create_agent',
      mcp: { serverId: 'assistant', serverName: 'assistant', toolName: 'create_agent' },
      execution: { phase: 'running' }
    })
    expect(resolveToolRoute(agentConfigPending)).toEqual({ kind: 'agent-config', placement: 'timeline' })

    const resourceIdentityDone = makeView({
      wireName: 'mcp__assistant__create_agent',
      mcp: { serverId: 'assistant', serverName: 'assistant', toolName: 'create_agent' },
      execution: {
        phase: 'done',
        output: {
          storage: 'inline',
          raw: {
            ok: true,
            kind: 'agent',
            agentId: 'a1',
            name: 'Helper',
            emoji: '🤖',
            description: 'Helps',
            summary: []
          },
          isError: false
        }
      }
    })
    expect(resolveToolRoute(resourceIdentityDone)).toEqual({
      kind: 'resource-identity-card',
      placement: 'inline-card'
    })

    const scheduled = makeView({
      wireName: `mcp__cherry-tools__${CRON_TOOL_NAME}`,
      mcp: { serverId: 'cherry-tools', serverName: 'cherry-tools', toolName: CRON_TOOL_NAME },
      input: { action: 'add' },
      execution: {
        phase: 'done',
        output: {
          storage: 'inline',
          raw: `Job created: ${JSON.stringify({ id: 'cron-1', name: 'Digest' })}`,
          isError: false
        }
      }
    })
    expect(resolveToolRoute(scheduled)).toEqual({ kind: 'scheduled-task-card', placement: 'inline-card' })

    const channelQr = makeView({
      wireName: 'mcp__cherry-tools__config',
      mcp: { serverId: 'cherry-tools', serverName: 'cherry-tools', toolName: 'config' },
      input: { action: 'add_channel', auth_mode: 'qr' }
    })
    expect(resolveToolRoute(channelQr)).toEqual({ kind: 'channel-auth-qr', placement: 'timeline' })
  })

  it('keeps namesake tools from unrelated servers out of built-in actions', () => {
    for (const toolName of ['report_artifacts', 'create_agent', 'web_fetch', 'navigate']) {
      const view = makeView({
        wireName: `mcp__other__${toolName}`,
        mcp: { serverId: 'other', serverName: 'cherry-tools', toolName }
      })
      expect(resolveToolRoute(view)).toEqual({ kind: 'mcp-fallback', placement: 'timeline' })
    }
  })

  it('unifies web-search across builtin, canonical.kind === web_search, and mcp__cherry-tools__web_search without metadata', () => {
    const canonicalWebSearch = makeView({
      wireName: 'custom_search_wrapper',
      canonical: { kind: 'web_search', title: 'Web search', query: 'cherry' },
      mcp: { serverId: 'custom', serverName: 'Custom', toolName: 'custom_search_wrapper' }
    })
    expect(resolveToolRoute(canonicalWebSearch)).toEqual({ kind: 'web-search', placement: 'timeline' })

    const cherryWebSearchNoMeta = makeView({
      wireName: 'mcp__cherry-tools__web_search',
      mcp: { serverId: 'cherry-tools', serverName: 'cherry-tools', toolName: 'web_search' }
    })
    expect(resolveToolRoute(cherryWebSearchNoMeta)).toEqual({ kind: 'web-search', placement: 'timeline' })

    const uppercaseWebSearch = makeView({ wireName: 'WebSearch', toolType: 'provider' })
    expect(resolveToolRoute(uppercaseWebSearch)).toEqual({ kind: 'web-search', placement: 'timeline' })
  })

  it('orders canonical tool rendering ahead of generic mcp-fallback, while non-canonical 3rd-party MCP hits mcp-fallback', () => {
    const canonicalOverMcp = makeView({
      wireName: 'mcp__local__read_file',
      mcp: { serverId: 'local', serverName: 'local', toolName: 'read_file' },
      canonical: { kind: 'read', title: 'Read', filePath: '/a.ts' }
    })
    expect(resolveToolRoute(canonicalOverMcp)).toEqual({ kind: 'agent-tool', placement: 'timeline' })

    const thirdPartyMcp = makeView({
      wireName: 'mcp__github__list_issues',
      mcp: { serverId: 'github', serverName: 'GitHub', toolName: 'list_issues' }
    })
    expect(resolveToolRoute(thirdPartyMcp)).toEqual({ kind: 'mcp-fallback', placement: 'timeline' })
  })

  it('routes built-in knowledge search, image generation, cherry session, automation repl, ask user question, and hidden unknown tools', () => {
    expect(resolveToolRoute(makeView({ wireName: KB_SEARCH_TOOL_NAME, toolType: 'builtin' })).kind).toBe(
      'knowledge-search'
    )
    expect(resolveToolRoute(makeView({ wireName: GENERATE_IMAGE_TOOL_NAME, toolType: 'builtin' })).kind).toBe(
      'generate-image'
    )
    expect(
      resolveToolRoute(
        makeView({
          wireName: `mcp__cherry-tools__${SESSION_CREATE_TOOL_NAME}`,
          mcp: { serverId: 'cherry-tools', serverName: 'cherry-tools', toolName: SESSION_CREATE_TOOL_NAME }
        })
      ).kind
    ).toBe('cherry-session')
    expect(resolveToolRoute(makeView({ wireName: 'AskUserQuestion', toolType: 'provider' })).kind).toBe(
      'ask-user-question'
    )

    const unknownBuiltin = makeView({ wireName: 'unknown_provider_tool', toolType: 'builtin' })
    expect(resolveToolRoute(unknownBuiltin)).toEqual({ kind: 'agent-tool', placement: 'hidden' })
    expect(canRenderToolCall(unknownBuiltin)).toBe(false)
  })

  it('routes canonical cherry:* custom types, canonical ask_user_question, builtin_generate_image, and cherry_tools aliases', () => {
    const customRoutes: Array<[string, string]> = [
      [CHERRY_CUSTOM_TOOL_TYPE.AUTOMATION_REPL, 'automation-repl'],
      [CHERRY_CUSTOM_TOOL_TYPE.META, 'meta-tool'],
      [CHERRY_CUSTOM_TOOL_TYPE.KB_SEARCH, 'knowledge-search'],
      [CHERRY_CUSTOM_TOOL_TYPE.GENERATE_IMAGE, 'generate-image'],
      [CHERRY_CUSTOM_TOOL_TYPE.SESSION_CREATE, 'cherry-session'],
      [CHERRY_CUSTOM_TOOL_TYPE.SESSION_SEND, 'cherry-session'],
      [CHERRY_CUSTOM_TOOL_TYPE.TO_MARKDOWN, 'agent-tool']
    ]
    for (const [customType, expectedKind] of customRoutes) {
      const view = makeView({
        wireName: 'wrapped_custom_tool',
        canonical: {
          kind: 'custom',
          customType,
          payload: {},
          fallback: { kind: 'generic', title: customType, category: 'other' }
        }
      })
      expect(resolveToolRoute(view)).toEqual({ kind: expectedKind, placement: 'timeline' })
    }

    const reportCustom = makeView({
      wireName: 'wrapped_report',
      canonical: {
        kind: 'custom',
        customType: CHERRY_CUSTOM_TOOL_TYPE.REPORT_ARTIFACTS,
        payload: {},
        fallback: { kind: 'generic', title: 'Report Artifacts', category: 'file' }
      }
    })
    expect(resolveToolRoute(reportCustom)).toEqual({ kind: 'report-artifacts', placement: 'hidden' })

    expect(
      resolveToolRoute(
        makeView({
          wireName: 'clarify',
          canonical: {
            kind: 'ask_user_question',
            questions: [{ question: 'Pick?', header: 'Pick', options: [], multiSelect: false }]
          }
        })
      )
    ).toEqual({ kind: 'ask-user-question', placement: 'timeline' })

    expect(
      resolveToolRoute(makeView({ wireName: `builtin_${GENERATE_IMAGE_TOOL_NAME}`, toolType: 'builtin' })).kind
    ).toBe('generate-image')

    expect(
      resolveToolRoute(
        makeView({
          wireName: `mcp__cherry_tools__${TO_MARKDOWN_TOOL_NAME}`,
          mcp: { serverId: 'cherry_tools', serverName: 'cherry-tools', toolName: TO_MARKDOWN_TOOL_NAME }
        })
      )
    ).toEqual({ kind: 'agent-tool', placement: 'timeline' })

    for (const view of [
      makeView({
        wireName: 'codemode',
        canonical: {
          kind: 'custom',
          customType: 'pi:codemode',
          payload: { code: 'return 1' },
          fallback: { kind: 'generic', name: 'codemode', title: 'Run codemode', category: 'shell' }
        }
      }),
      makeView({ wireName: 'codemode', toolType: 'builtin' }),
      makeView({
        wireName: 'legacy_meta',
        canonical: {
          kind: 'custom',
          customType: CHERRY_CUSTOM_TOOL_TYPE.META,
          payload: { toolName: 'codemode', input: { code: 'return 1' } },
          fallback: { kind: 'generic', name: 'codemode', title: 'Run codemode', category: 'shell' }
        }
      })
    ]) {
      expect(resolveToolRoute(view)).toEqual({ kind: 'agent-tool', placement: 'timeline' })
    }
  })
})

it('routes builtin todo_write without canonical metadata to the agent timeline', () => {
  expect(resolveToolRoute(makeView({ wireName: 'todo_write', toolType: 'builtin' }))).toEqual({
    kind: 'agent-tool',
    placement: 'timeline'
  })
})

it('routes consolidated domain MCP server calls and keeps legacy cherry-tools aliases working', () => {
  const cases: Array<[string, string, string, string]> = [
    ['gen-ui', 'render_ui', 'gen-ui', 'timeline'],
    ['files', REPORT_ARTIFACTS_TOOL_NAME, 'report-artifacts', 'hidden'],
    ['schedules', CRON_TOOL_NAME, 'scheduled-task-card', 'inline-card'],
    ['workspace', 'config', 'channel-auth-qr', 'timeline'],
    ['web-search', 'web_search', 'web-search', 'timeline'],
    ['workspace', SESSION_CREATE_TOOL_NAME, 'cherry-session', 'timeline'],
    ['files', TO_MARKDOWN_TOOL_NAME, 'agent-tool', 'timeline'],
    ['app', 'navigate', 'navigate-card', 'inline-card'],
    ['assistant', 'navigate', 'navigate-card', 'inline-card']
  ]
  for (const [server, toolName, kind, placement] of cases) {
    const view = makeView({
      wireName: `mcp__${server}__${toolName}`,
      mcp: { serverId: server, serverName: server, toolName },
      input:
        toolName === 'cron'
          ? { action: 'add' }
          : toolName === 'config'
            ? { action: 'add_channel', auth_mode: 'qr' }
            : toolName === 'navigate'
              ? { path: '/settings/model' }
              : undefined,
      execution:
        toolName === 'cron'
          ? {
              phase: 'done',
              output: {
                storage: 'inline',
                raw: `Job created: ${JSON.stringify({ id: 'cron-1', name: 'Digest' })}`,
                isError: false
              }
            }
          : toolName === 'navigate'
            ? {
                phase: 'done',
                output: {
                  storage: 'inline',
                  raw: 'Navigate link created: /settings/model',
                  isError: false
                }
              }
            : { phase: 'done', output: { storage: 'inline', raw: 'ok', isError: false } }
    })
    expect(resolveToolRoute(view), `${server}/${toolName}`).toEqual({ kind, placement })
  }
})
