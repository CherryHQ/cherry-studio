import { describe, expect, it, vi } from 'vitest'

import type { ToolApprovalOption } from '@cherrystudio/agent-runtime/tools'
import { jsonRpcResponseSchema } from '@cherrystudio/remote-protocol'
import { interactionFormSchema } from '@cherrystudio/remote-protocol/agent'
import { previewAgentConfigChange } from '@main/ai/agents/agentConfigTool'
import type { AgentConfigChangePreview } from '@shared/ai/agentConfigToolOutput'

import { projectInteractionContent, sha256 } from '../agentQueries'
import {
  computeInteractionDigest,
  describeInteraction,
  inputDigest,
  interactionCommandPolicy,
  projectInteractionForm,
  resolveInteractionSubmission,
  resolveLegacyInteractionResponse
} from '../interactionProjection'

vi.mock('@main/ai/agents/agentConfigTool', () => ({ previewAgentConfigChange: vi.fn(() => ({ ok: false })) }))

const identity = {
  interactionId: 'approval',
  revision: '1',
  executionId: 'execution',
  toolCallId: 'call',
  status: 'pending'
} as const

const firstQuestion = {
  id: 'scope',
  question: 'Which folders?',
  header: 'Scope',
  options: [
    { id: 'src', label: 'Source' },
    { id: 'docs', label: 'Docs' }
  ],
  multiSelect: true
}
const secondQuestion = { question: 'What should run?', header: 'Checks', options: [] }

describe('remote interaction projection', () => {
  it('shows approval command, risk and policy evidence separately from the raw input', () => {
    const input = { command: 'rm scratch.txt', cwd: '/work', cherryApprovalExecution: 'internal' }
    const policy = interactionCommandPolicy({
      callProviderMetadata: {
        cherry: {
          commandPolicy: {
            reason: 'Check destructive commands',
            rules: [{ evidence: 'rm scratch.txt' }]
          }
        }
      }
    })
    const { summary, form } = describeInteraction(identity, 'Bash', input, policy)
    expect(summary).toMatchObject({ summary: 'Bash', toolName: 'Bash', hasForm: true, inputDigest: inputDigest(input) })
    expect(form).toMatchObject({
      formType: 'tool-approval',
      blocks: [
        { kind: 'code', language: 'sh', text: 'rm scratch.txt' },
        { kind: 'kv', entries: [{ label: 'cwd', value: '/work' }] }
      ],
      fields: [{ id: 'reason', kind: 'text', collapsible: true }],
      actions: [
        { id: 'deny', submitMode: 'always' },
        { id: 'allow', tone: 'primary', submitMode: 'always' }
      ]
    })
    expect(form?.notices).toEqual(
      expect.arrayContaining([
        { tone: 'warning', text: 'Check destructive commands\nrm scratch.txt' },
        { tone: 'danger', text: expect.any(String) }
      ])
    )
    expect(resolveInteractionSubmission(form, input, { kind: 'submit', actionId: 'allow' })).toEqual({ approved: true })
    expect(
      resolveInteractionSubmission(form, input, {
        kind: 'submit',
        actionId: 'deny',
        values: { reason: ' Use a copy ' }
      })
    ).toEqual({ approved: false, reason: 'Use a copy', reasonSource: 'user' })
    expect(() => resolveInteractionSubmission(form, input, { kind: 'submit', actionId: 'allow-always' })).toThrow(
      expect.objectContaining({ data: { reason: 'CONFLICT', message: 'Unknown interaction action' } })
    )
    expect(() =>
      resolveInteractionSubmission(form, input, {
        kind: 'submit',
        actionId: 'allow',
        values: { reason: 'x'.repeat(4097) }
      })
    ).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'CONFLICT', details: { fieldId: 'reason' } }) })
    )
  })

  it('preserves ordered Codex options and exact amendment and denial IDs', () => {
    const execPolicy = JSON.stringify({ acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } })
    const networkPolicy = JSON.stringify({
      applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.org', action: 'deny' } }
    })
    const localPermissionOptions: ToolApprovalOption[] = [
      { optionId: 'acceptForSession', decision: 'acceptForSession', label: 'allow_session', name: 'For session' },
      {
        optionId: execPolicy,
        decision: 'acceptAlways',
        label: 'allow_always_target',
        labelTarget: 'git status',
        name: 'Allow policy'
      },
      {
        optionId: networkPolicy,
        decision: 'decline',
        label: 'deny_always_host',
        labelTarget: 'example.org',
        name: 'Reject host'
      },
      { optionId: 'decline', decision: 'decline', name: 'Decline' },
      { optionId: 'cancel', decision: 'cancel', name: 'Cancel' }
    ]
    const input = { command: 'git status', availableDecisions: [execPolicy], localPermissionOptions }
    const form = projectInteractionForm('Codex: Command', input)
    expect(form?.actions.map(({ id }) => id)).toEqual(localPermissionOptions.map(({ optionId }) => optionId))
    expect(form?.actions[2]).toMatchObject({ labelParams: { host: 'example.org' }, tone: 'destructive' })
    expect(form?.blocks).toEqual([{ kind: 'code', language: 'sh', text: 'git status' }])
    expect(form?.dismissActionId).toBe('cancel')
    for (const [actionId, approved] of [
      [execPolicy, true],
      [networkPolicy, false],
      ['cancel', false]
    ] as const) {
      expect(resolveInteractionSubmission(form, input, { kind: 'submit', actionId })).toEqual({
        approved,
        updatedInput: { localPermissionOption: actionId }
      })
    }
  })

  it('shows arbitrary ACP choices and persistence warnings, and maps Local Claude’s session button', () => {
    const options: ToolApprovalOption[] = [
      {
        optionId: 'native-persist',
        decision: 'acceptAlways',
        name: 'Always for this project',
        warning: 'Trust the project first',
        persistent: true
      },
      { optionId: 'native-reject', decision: 'decline', name: 'Reject this request' }
    ]
    const acp = { localAcpTool: { title: 'Archive', rawInput: { targets: ['tmp'] } }, localPermissionOptions: options }
    const acpForm = projectInteractionForm('ACP: run_command', acp)
    expect(acpForm?.title).toBe('ACP: Archive')
    expect(acpForm?.actions[0]).toMatchObject({ id: 'native-persist', label: 'Always for this project' })
    expect(acpForm?.notices).toEqual([
      { actionId: 'native-persist', tone: 'warning', text: 'Trust the project first' },
      { actionId: 'native-persist', tone: 'info', text: expect.any(String) }
    ])
    expect(acpForm?.blocks).toEqual([{ kind: 'json', value: acp.localAcpTool }])

    const external = {
      externalTool: { title: 'Archive', rawInput: { targets: ['tmp'] } },
      localPermissionOptions: options
    }
    const externalForm = projectInteractionForm('run_command', external)
    expect(externalForm?.title).toBe('ACP: Archive')
    expect(externalForm?.blocks).toEqual([{ kind: 'json', value: external.externalTool }])

    const hostWriteForm = projectInteractionForm('Write', {
      path: '/tmp/out.txt',
      content: 'hello',
      externalTool: { title: 'Write', name: 'Write', kind: 'edit', locations: [{ path: '/tmp/out.txt' }] },
      localPermissionOptions: options
    })
    expect(hostWriteForm?.title).toBe('ACP: Write')
    expect(hostWriteForm?.blocks).toEqual([
      {
        kind: 'kv',
        entries: [
          { label: 'path', value: '/tmp/out.txt' },
          { label: 'content', value: 'hello' }
        ]
      }
    ])
    const claude = {
      localPermissionOptions: [
        { optionId: 'allow', decision: 'accept', name: 'Allow' },
        { optionId: 'allow_session', decision: 'acceptForSession', name: 'For session' },
        { optionId: 'deny', decision: 'decline', name: 'Deny' }
      ]
    }
    const claudeForm = projectInteractionForm('Local Claude', claude)
    expect(claudeForm?.actions.map(({ id }) => id)).toEqual(['allow', 'allow_session', 'deny'])
    expect(resolveInteractionSubmission(claudeForm, claude, { kind: 'submit', actionId: 'allow_session' })).toEqual({
      approved: true,
      updatedInput: { localPermissionOption: 'allow_session' }
    })
  })

  it('binds the structured configuration preview to the digest only while pending', () => {
    const config: AgentConfigChangePreview = {
      ok: true,
      summary: ['Description: Old → New'],
      details: [{ field: 'Description', from: 'Old', to: 'New' }]
    }
    const created: AgentConfigChangePreview = {
      ok: true,
      resource: {
        kind: 'agent',
        name: 'Reviewer',
        emoji: '🔎',
        description: 'Reviews pull requests',
        highlights: ['Model: GPT', 'Read-only']
      }
    }
    const input = { description: 'New' }
    vi.mocked(previewAgentConfigChange)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(created)
    try {
      const { summary, form } = describeInteraction(identity, 'mcp__assistant__update_agent', input)
      expect(form?.blocks).toEqual([
        { kind: 'text', text: 'Description: Old → New' },
        { kind: 'kv', entries: [{ label: 'Description', value: 'Old → New' }] }
      ])
      expect(summary.inputDigest).toBe(computeInteractionDigest(identity.interactionId, 'pending', input))
      expect(computeInteractionDigest(identity.interactionId, 'approved', input)).toBe(inputDigest(input))
      expect(summary.inputDigest).not.toBe(inputDigest(input))
      const createdForm = projectInteractionForm(
        'mcp__assistant__create_agent',
        {},
        previewAgentConfigChange(identity.interactionId)
      )
      expect(createdForm?.blocks).toEqual([
        { kind: 'text', title: '🔎 Reviewer', text: 'Reviews pull requests\nModel: GPT\nRead-only' }
      ])
    } finally {
      vi.mocked(previewAgentConfigChange).mockReset()
    }
  })

  it('keeps single-question header as subtitle', () => {
    const form = projectInteractionForm('AskUserQuestion', { questions: [firstQuestion] })
    expect(form).toMatchObject({ presentation: 'sheet', subtitle: 'Scope' })
  })

  it('omits customText and preserves option ids when allowCustomAnswer is false', () => {
    const form = projectInteractionForm('AskUserQuestion', {
      responseMode: 'native-request',
      questions: [
        {
          id: 'interaction_1',
          question: 'Choose target',
          header: 'Question',
          allowCustomAnswer: false,
          options: [
            { id: 'opt-a', label: 'Same' },
            { id: 'opt-b', label: 'Same' }
          ],
          multiSelect: false
        }
      ]
    })
    expect(form?.formType).toBe('native-question')
    if (!form?.fields?.length) throw new Error('Expected projected form fields')
    const [field] = form.fields
    expect(field).toMatchObject({
      id: 'interaction_1',
      kind: 'select',
      options: [
        { value: 'opt-a', label: 'Same' },
        { value: 'opt-b', label: 'Same' }
      ]
    })
    expect('customText' in field ? field.customText : undefined).toBeUndefined()
  })

  it('returns classic answers and supplemental notes, and allows cancellation with empty fields', () => {
    const input = { questions: [firstQuestion, secondQuestion] }
    const form = projectInteractionForm('AskUserQuestion', input)
    expect(form).toMatchObject({
      presentation: 'stepper',
      steps: [{ fieldIds: ['scope'] }, { fieldIds: ['What should run?'] }],
      fields: [{ id: 'scope', kind: 'select', multiple: true, customText: { mode: 'note' } }, { kind: 'select' }],
      dismissActionId: 'cancel'
    })
    expect(
      resolveInteractionSubmission(form, input, {
        kind: 'submit',
        actionId: 'submit',
        values: {
          scope: { selected: ['src', 'docs'], text: 'Include fixtures' },
          'What should run?': { selected: [], text: 'Unit checks' }
        }
      })
    ).toEqual({
      approved: true,
      updatedInput: {
        ...input,
        answers: { scope: 'Source, Docs', 'What should run?': 'Unit checks' },
        annotations: { 'Which folders?': { notes: 'Include fixtures' } }
      }
    })
    expect(resolveInteractionSubmission(form, input, { kind: 'submit', actionId: 'cancel' })).toEqual({
      approved: false
    })
    for (const values of [{ scope: ['not-offered'] }, { scope: ['src'] }, { scope: ['src', 'src'] }]) {
      expect(() => resolveInteractionSubmission(form, input, { kind: 'submit', actionId: 'submit', values })).toThrow(
        expect.objectContaining({ data: expect.objectContaining({ reason: 'CONFLICT' }) })
      )
    }
  })

  it('synthesizes native replies for submit, interview shortcuts and legacy answers', () => {
    const input = {
      questions: [firstQuestion, secondQuestion],
      responseMode: 'native-request',
      interviewActions: ['discuss', 'skip-interview']
    }
    const form = projectInteractionForm('builtin_AskUserQuestion', input)
    expect(form?.actions.map(({ id, submitMode }) => [id, submitMode])).toEqual([
      ['cancel', 'always'],
      ['discuss', 'always'],
      ['skip-interview', 'always'],
      ['submit', 'validate-required']
    ])
    expect(
      resolveInteractionSubmission(form, input, {
        kind: 'submit',
        actionId: 'discuss',
        values: { 'What should run?': { selected: [], text: 'A custom check' } }
      })
    ).toMatchObject({
      approved: true,
      updatedInput: { action: 'discuss', selections: [{ selected: [] }, { selected: [], freeform: true }] }
    })
    expect(resolveInteractionSubmission(form, input, { kind: 'submit', actionId: 'skip-interview' })).toMatchObject({
      approved: true,
      updatedInput: { action: 'skip-interview' }
    })
    expect(
      resolveInteractionSubmission(form, input, {
        kind: 'submit',
        actionId: 'submit',
        values: { scope: 'docs', 'What should run?': { selected: [], text: 'Unit tests' } }
      })
    ).toMatchObject({
      approved: true,
      updatedInput: { action: 'submit', selections: [{ selected: ['docs'] }, { selected: [], notes: 'Unit tests' }] }
    })
    expect(
      resolveLegacyInteractionResponse('question', input, {
        kind: 'answer',
        answers: { 'Which folders?': 'Source, Docs', 'What should run?': 'Unit tests' }
      })
    ).toMatchObject({
      approved: true,
      updatedInput: {
        action: 'submit',
        selections: [{ selected: ['src', 'docs'] }, { selected: [], notes: 'Unit tests' }]
      }
    })
    expect(resolveLegacyInteractionResponse('decision', {}, { kind: 'deny', reason: 'No thanks' })).toEqual({
      approved: false,
      reason: 'No thanks',
      reasonSource: 'user'
    })
    expect(resolveLegacyInteractionResponse('decision', {}, { kind: 'deny' })).toEqual({ approved: false })
  })

  it('projects a complete typed elicitation schema and does not accept invalid JSON Schema values', () => {
    const input = {
      elicitation: {
        message: 'Set options',
        agentName: 'Codex',
        schema: {
          properties: {
            email: { type: 'string', format: 'email', minLength: 5, maxLength: 60 },
            level: { type: 'integer', minimum: 1, maximum: 4, default: 2 },
            enabled: { type: 'boolean', default: false },
            choice: { type: 'string', oneOf: [{ const: 'a', title: 'First' }] },
            mode: { type: 'string', enum: ['plain', 'rich'], default: 'plain' },
            weight: { type: 'number', minimum: 0, maximum: 1 },
            tags: {
              type: 'array',
              items: { anyOf: [{ const: 'one', title: 'One' }] },
              minItems: 1,
              maxItems: 2,
              default: ['one']
            }
          },
          required: ['email', 'level', 'enabled', 'choice', 'weight', 'tags']
        }
      }
    }
    const form = projectInteractionForm('AskUserQuestion', input)
    expect(interactionFormSchema.parse(form).fields).toMatchObject([
      { id: 'email', kind: 'text', format: 'email', minLength: 5, maxLength: 60, required: true },
      { id: 'level', kind: 'integer', minimum: 1, maximum: 4, defaultValue: 2 },
      { id: 'enabled', kind: 'boolean', defaultValue: false },
      { id: 'choice', kind: 'select', options: [{ value: 'a', label: 'First' }] },
      { id: 'mode', kind: 'select', defaultValue: 'plain', required: false },
      { id: 'weight', kind: 'number', minimum: 0, maximum: 1 },
      { id: 'tags', kind: 'select', multiple: true, minItems: 1, maxItems: 2, defaultValue: ['one'] }
    ])
    const values = { email: 'user@example.org', level: 2, weight: 0.5, enabled: false, choice: 'a', tags: ['one'] }
    expect(resolveInteractionSubmission(form, input, { kind: 'submit', actionId: 'accept', values })).toEqual({
      approved: true,
      updatedInput: {
        elicitationAction: 'accept',
        elicitationContent: values,
        answers: {
          email: 'user@example.org',
          level: '2',
          weight: '0.5',
          enabled: 'false',
          choice: 'First',
          tags: 'One'
        }
      }
    })
    for (const invalid of [
      {},
      { ...values, email: 'invalid' },
      { ...values, choice: 'wrong' },
      { ...values, level: 2.5 },
      { ...values, weight: 2 },
      { ...values, tags: [] },
      { ...values, added: true }
    ]) {
      expect(() =>
        resolveInteractionSubmission(form, input, { kind: 'submit', actionId: 'accept', values: invalid })
      ).toThrow(expect.objectContaining({ data: expect.objectContaining({ reason: 'CONFLICT' }) }))
    }
    for (const actionId of ['cancel', 'decline']) {
      expect(resolveInteractionSubmission(form, input, { kind: 'submit', actionId })).toEqual({
        approved: false,
        updatedInput: { elicitationAction: actionId }
      })
    }
  })

  it('pins the exact UTF-8 bytes for oversized forms separately from the original input', () => {
    const input = { code: '世界🌍'.repeat(1200) }
    const pins = new Map<string, Uint8Array>()
    const description = describeInteraction(identity, 'Execute', input)
    const interaction = projectInteractionContent('message', input, description, pins)
    const form = interaction.form
    if (!form || 'version' in form) throw new Error('Expected referenced form')
    const bytes = pins.get(`${form.ref.contentId}:${form.ref.revision}`)!
    expect(form.ref).toMatchObject({
      revision: '1',
      mediaType: 'application/json',
      byteLength: String(bytes.length),
      sha256: sha256(bytes)
    })
    expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({ blocks: [{ kind: 'code', text: input.code }] })
    expect(interaction.input).toHaveProperty('ref')
    expect(pins.size).toBe(2)
  })

  it('produces JSON-RPC valid payloads without explicit undefined values across all form families', () => {
    const assertJsonRpcValid = (result: unknown) => {
      const parsed = jsonRpcResponseSchema.parse({ jsonrpc: '2.0', id: 1, result })
      expect('result' in parsed).toBe(true)
    }

    const cases: Array<{ toolName: string | undefined; input: unknown; preview?: AgentConfigChangePreview }> = [
      { toolName: undefined, input: { plan: 'step 1' } },
      { toolName: 'Edit', input: { plan: 'step 1', filePath: 'README.md' } },
      {
        toolName: 'Codex: Command',
        input: {
          command: 'ls',
          localPermissionOptions: [
            { optionId: 'allow_once', decision: 'accept', name: 'Allow once' },
            {
              optionId: 'allow_custom',
              decision: 'acceptAlways',
              label: 'allow_always_target',
              labelTarget: 'ls',
              name: 'Always allow ls'
            }
          ]
        }
      },
      {
        toolName: 'Codex: Command',
        input: {
          command: 'pwd',
          localPermissionOptions: [
            { optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' },
            { optionId: 'cancel', decision: 'cancel', label: 'cancel', name: 'Cancel' }
          ]
        }
      },
      {
        toolName: 'mcp__assistant__update_agent',
        input: { description: 'Updated' },
        preview: { ok: true, summary: ['Description: Old → Updated'], details: undefined }
      },
      {
        toolName: 'mcp__assistant__update_agent',
        input: { description: 'Minimal' },
        preview: { ok: true }
      },
      {
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: 'Pick one',
              options: [{ label: 'Alpha' }, { id: 'beta', label: 'Beta', description: 'Second choice' }]
            }
          ]
        }
      },
      {
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            { question: 'First?', options: [{ label: 'Yes' }] },
            { question: 'Second?', header: 'Details', options: [{ label: 'No', description: 'Skip' }] }
          ]
        }
      },
      {
        toolName: 'builtin_AskUserQuestion',
        input: {
          responseMode: 'native-request',
          interviewActions: ['discuss', 'skip-interview'],
          questions: [firstQuestion, secondQuestion]
        }
      },
      {
        toolName: 'AskUserQuestion',
        input: {
          elicitation: {
            message: 'Minimal inputs',
            agentName: 'Codex',
            schema: {
              properties: {
                enabled: { type: 'boolean' },
                count: { type: 'integer' },
                ratio: { type: 'number' },
                note: { type: 'string' },
                choice: { type: 'string', enum: ['a', 'b'] },
                tags: { type: 'array', items: { enum: ['x', 'y'] } }
              },
              required: []
            }
          }
        }
      },
      {
        toolName: 'AskUserQuestion',
        input: {
          elicitation: {
            message: 'Full inputs',
            agentName: 'Codex',
            schema: {
              title: 'Settings',
              description: 'Provide configuration values',
              properties: {
                email: { type: 'string', format: 'email', minLength: 5, maxLength: 60, default: 'a@b.co' },
                level: { type: 'integer', minimum: 1, maximum: 4, default: 2 },
                enabled: { type: 'boolean', default: true },
                choice: {
                  type: 'string',
                  oneOf: [{ const: 'a', title: 'First', description: 'First choice' }],
                  default: 'a'
                },
                tags: {
                  type: 'array',
                  items: { anyOf: [{ const: 'one', title: 'One', description: 'Tag one' }] },
                  minItems: 1,
                  maxItems: 2,
                  default: ['one']
                }
              },
              required: ['email']
            }
          }
        }
      }
    ]

    try {
      for (const testCase of cases) {
        if (testCase.preview) vi.mocked(previewAgentConfigChange).mockReturnValueOnce(testCase.preview)
        const described = describeInteraction(identity, testCase.toolName, testCase.input)
        assertJsonRpcValid(described.summary)
        if (described.form) assertJsonRpcValid(described.form)
        assertJsonRpcValid(projectInteractionContent('message', testCase.input, described, undefined, false))
        assertJsonRpcValid(projectInteractionContent('message', testCase.input, described, undefined, true))
      }
    } finally {
      vi.mocked(previewAgentConfigChange).mockReset()
    }
  })

  it.each(['PowerShell', 'powershell'])('includes destructive risk notices for raw %s tool approvals', (toolName) => {
    const { form } = describeInteraction(identity, toolName, {
      command: 'Remove-Item -Recurse -Force ./dist'
    })
    expect(form?.notices).toEqual(expect.arrayContaining([{ tone: 'danger', text: expect.any(String) }]))

    const aliasAction = describeInteraction(identity, toolName, {
      command: 'rm ./scratch.txt'
    })
    expect(aliasAction.form?.notices).toHaveLength(2)
    expect(aliasAction.form?.notices).toEqual([
      { tone: 'danger', text: expect.any(String) },
      { tone: 'danger', text: expect.any(String) }
    ])

    const commentedWhatIf = describeInteraction(identity, toolName, {
      command: 'rm ./scratch.txt # -WhatIf'
    })
    expect(commentedWhatIf.form?.notices).toEqual(aliasAction.form?.notices)

    const blockCommentedWhatIf = describeInteraction(identity, toolName, {
      command: 'rm ./scratch.txt <# -WhatIf #>'
    })
    expect(blockCommentedWhatIf.form?.notices).toEqual(aliasAction.form?.notices)

    const aliasDryRun = describeInteraction(identity, toolName, {
      command: 'rm ./scratch.txt -WhatIf'
    })
    expect(aliasDryRun.form?.notices).toBeUndefined()

    const hereStringLiteral = describeInteraction(identity, toolName, {
      command: "Remove-Item -LiteralPath @'\nfoo' -WhatIf\n'@"
    })
    expect(hereStringLiteral.form?.notices).toEqual(aliasAction.form?.notices)

    const hereStringPreviewed = describeInteraction(identity, toolName, {
      command: "Remove-Item -LiteralPath @'\nfoo' -WhatIf\n'@ -WhatIf"
    })
    expect(hereStringPreviewed.form?.notices).toBeUndefined()

    const blockCommentCmdPreview = describeInteraction(identity, toolName, {
      command: 'Remove-Item ./scratch.txt <# Remove-Item preview #> -WhatIf'
    })
    expect(blockCommentCmdPreview.form?.notices).toBeUndefined()
  })
})
