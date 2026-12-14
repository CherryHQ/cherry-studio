import { describe, expect, it } from 'vitest'

import { ampAcpAdapter } from '@cherrystudio/agent-runtime-amp-acp'
import { antigravityPreset } from '@cherrystudio/agent-runtime-antigravity-acp'
import { clinePreset } from '@cherrystudio/agent-runtime-cline-acp'
import { codeBuddyPreset } from '@cherrystudio/agent-runtime-codebuddy-acp'
import { copilotAcpAdapter } from '@cherrystudio/agent-runtime-copilot-acp'
import { dshAcpAdapter } from '@cherrystudio/agent-runtime-deepseek-harness-acp'
import { factoryAcpAdapter } from '@cherrystudio/agent-runtime-factory-acp'
import { createGrokAcpAdapter } from '@cherrystudio/agent-runtime-grok-acp'
import { hermesPreset } from '@cherrystudio/agent-runtime-hermes-acp'
import { kimiAcpAdapter } from '@cherrystudio/agent-runtime-kimi-acp'
import { kiroAcpAdapter } from '@cherrystudio/agent-runtime-kiro-acp'
import { minimaxPreset } from '@cherrystudio/agent-runtime-minimax-acp'
import { ompAcpAdapter } from '@cherrystudio/agent-runtime-omp-acp'
import { kiloAcpAdapter, openCodeAcpAdapter } from '@cherrystudio/agent-runtime-opencode-acp'
import { piAcpAdapter } from '@cherrystudio/agent-runtime-pi-acp'
import { createQwenAcpAdapter } from '@cherrystudio/agent-runtime-qwen-acp'
import { CanonicalToolCallSchema } from '@cherrystudio/agent-runtime/tools'

describe('ACP harness-specific tool projections', () => {
  it('projects Antigravity, Qwen, DeepSeek Harness, Grok, OpenCode/Kilo, and Pi tools cleanly', () => {
    const agyEdit = antigravityPreset.protocol.projectToolCall?.({
      title: 'Edit README',
      name: 'replace_file_content',
      rawInput: { TargetFile: '/repo/README.md', TargetContent: 'old', ReplacementContent: 'new', AllowMultiple: false }
    })
    expect(CanonicalToolCallSchema.parse(agyEdit)).toMatchObject({
      kind: 'edit',
      filePath: '/repo/README.md',
      oldString: 'old',
      newString: 'new'
    })

    const agySubagent = antigravityPreset.protocol.projectToolCall?.({
      title: 'Delegate review',
      initialTitle: 'invoke_subagent',
      linkedSessionIds: ['agy-child-1'],
      rawInput: { Role: 'Code Reviewer', Prompt: 'Review diff', Model: 'gemini-3-pro' }
    })
    expect(CanonicalToolCallSchema.parse(agySubagent)).toMatchObject({
      kind: 'subagent',
      description: 'Code Reviewer',
      prompt: 'Review diff',
      model: 'gemini-3-pro',
      sessionId: 'agy-child-1'
    })

    const agyMulti = antigravityPreset.protocol.projectToolCall?.({
      title: 'Multi edit',
      name: 'multi_replace_file_content',
      rawInput: {
        TargetFile: '/repo/a.ts',
        ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b', AllowMultiple: true }]
      }
    })
    expect(CanonicalToolCallSchema.parse(agyMulti)).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/a.ts',
      edits: [{ oldString: 'a', newString: 'b', replaceAll: true }]
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'Exit plan',
          name: 'exit_plan_mode',
          rawInput: { plan: '1. Inspect\n2. Fix' }
        })
      )
    ).toMatchObject({ kind: 'exit_plan_mode', plan: '1. Inspect\n2. Fix' })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'Send message',
          name: 'send_message',
          rawInput: { Recipient: 'sub-1', Message: 'Check test output' }
        })
      )
    ).toMatchObject({
      kind: 'subagent_control',
      action: 'message',
      targetIds: ['sub-1'],
      targetLabel: 'sub-1',
      message: 'Check test output'
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'manage_subagents',
          name: 'manage_subagents',
          rawInput: { Action: 'list' }
        })
      )
    ).toMatchObject({ kind: 'subagent_control', action: 'list' })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'manage_subagents',
          name: 'manage_subagents',
          rawInput: { Action: 'kill', ConversationIds: ['sub-1', 'sub-2'] }
        })
      )
    ).toMatchObject({ kind: 'subagent_control', action: 'stop', targetIds: ['sub-1', 'sub-2'] })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'define_subagent',
          name: 'define_subagent',
          rawInput: { Name: 'reviewer', Description: 'Code reviewer' }
        })
      )
    ).toMatchObject({ kind: 'generic', name: 'define_subagent', title: 'reviewer', category: 'subagent' })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'update_focus',
          name: 'update_focus',
          rawInput: { focus: 'Investigating auth refresh flow' }
        })
      )
    ).toMatchObject({
      kind: 'generic',
      name: 'update_focus',
      title: 'Investigating auth refresh flow',
      category: 'plan'
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'schedule',
          name: 'schedule',
          rawInput: { Prompt: 'Check build status', DurationSeconds: 60 }
        })
      )
    ).toMatchObject({ kind: 'generic', name: 'schedule', title: 'Check build status', category: 'plan' })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'run_workflow',
          name: 'run_workflow',
          rawInput: {
            Description: 'Fan out audit',
            ScriptPath: '/repo/scripts/audit.py',
            Script: 'print("hi")'
          }
        })
      )
    ).toMatchObject({
      kind: 'generic',
      name: 'run_workflow',
      title: 'Fan out audit',
      category: 'plan',
      locations: [{ path: '/repo/scripts/audit.py' }],
      blocks: [{ type: 'code', code: 'print("hi")', language: 'python' }]
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'swarm',
          name: 'swarm',
          rawInput: { action: 'add', name: 'worker-1', title: 'Audit workers' }
        })
      )
    ).toMatchObject({ kind: 'generic', name: 'swarm', title: 'Audit workers', category: 'subagent' })

    const qwenAdapter = createQwenAcpAdapter()
    expect(
      CanonicalToolCallSchema.parse(
        qwenAdapter.projectToolCall?.({
          title: 'Run shell',
          name: 'run_shell_command',
          rawInput: { command: 'ls', directory: '/repo' }
        })
      )
    ).toMatchObject({ kind: 'shell', command: 'ls', cwd: '/repo' })

    expect(
      CanonicalToolCallSchema.parse(
        qwenAdapter.projectToolCall?.({
          title: 'Explore: Docs',
          name: 'tool_call',
          _meta: { toolName: 'agent', subagentSessionReady: true },
          linkedSessionIds: ['qwen-child-1'],
          rawInput: { name: 'agent', arguments: { description: 'Inspect docs', prompt: 'Read README' } }
        })
      )
    ).toMatchObject({
      kind: 'subagent',
      description: 'Inspect docs',
      prompt: 'Read README',
      sessionId: 'qwen-child-1'
    })

    expect(
      CanonicalToolCallSchema.parse(
        dshAcpAdapter.projectToolCall?.({
          title: 'Write plan',
          name: 'todo_write',
          rawInput: { todos: [{ content: 'Run check', status: 'in_progress' }] }
        })
      )
    ).toMatchObject({ kind: 'todo_write', todos: [{ content: 'Run check', status: 'in_progress' }] })

    const grokAdapter = createGrokAcpAdapter({
      ask: async () => ({ outcome: 'cancelled' }),
      reviewPlan: async () => ({ approved: true })
    })
    expect(
      CanonicalToolCallSchema.parse(
        grokAdapter.projectToolCall?.({
          title: 'Read source',
          name: 'view_file',
          rawInput: { path: '/repo/g.ts', offset: 10, limit: 20 }
        })
      )
    ).toMatchObject({ kind: 'read', filePath: '/repo/g.ts', offset: 10, limit: 20 })

    expect(
      CanonicalToolCallSchema.parse(
        grokAdapter.projectToolCall?.({
          title: 'Inspect README',
          _meta: { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' }, 'x.ai/subagentModelName': 'Grok 4.6' },
          linkedSessionIds: ['grok-child-1'],
          rawInput: { description: 'Inspect README', prompt: 'Check README', subagent_type: 'explore' }
        })
      )
    ).toMatchObject({
      kind: 'subagent',
      description: 'Inspect README',
      subagentType: 'explore',
      model: 'Grok 4.6',
      sessionId: 'grok-child-1'
    })

    expect(
      CanonicalToolCallSchema.parse(
        grokAdapter.projectToolCall?.({
          title: 'Read uppercase',
          name: 'READ_FILE',
          rawInput: { path: '/repo/upper.ts' }
        })
      )
    ).toMatchObject({ kind: 'read', filePath: '/repo/upper.ts' })

    expect(
      CanonicalToolCallSchema.parse(
        grokAdapter.projectToolCall?.({
          title: 'Edit from diff block',
          name: 'edit_file',
          content: [{ type: 'diff', path: '/repo/diff.ts', oldText: 'old', newText: 'new' }]
        })
      )
    ).toMatchObject({ kind: 'edit', filePath: '/repo/diff.ts', oldString: 'old', newString: 'new' })

    expect(
      CanonicalToolCallSchema.parse(
        grokAdapter.projectToolCall?.({
          title: 'Multi-diff from blocks',
          name: 'replace',
          content: [
            { type: 'diff', path: '/repo/diff.ts', oldText: '1', newText: '2' },
            { type: 'diff', path: '/repo/diff.ts', oldText: '3', newText: '4' }
          ]
        })
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/diff.ts',
      edits: [
        { oldString: '1', newString: '2' },
        { oldString: '3', newString: '4' }
      ]
    })

    expect(
      CanonicalToolCallSchema.parse(
        grokAdapter.projectToolCall?.({
          title: 'Split-file diffs',
          name: 'replace',
          content: [
            { type: 'diff', path: '/repo/a.ts', oldText: '1', newText: '2' },
            { type: 'diff', path: '/repo/b.ts', oldText: '3', newText: '4' }
          ]
        })
      )
    ).toMatchObject({
      kind: 'generic',
      writtenPaths: ['/repo/a.ts', '/repo/b.ts']
    })

    expect(
      CanonicalToolCallSchema.parse(
        openCodeAcpAdapter.projectToolCall?.({
          title: 'Run tests',
          name: 'bash',
          rawInput: { command: 'vitest', workdir: '/repo' }
        })
      )
    ).toMatchObject({ kind: 'shell', command: 'vitest', cwd: '/repo' })

    expect(
      CanonicalToolCallSchema.parse(
        kiloAcpAdapter.projectToolCall?.({
          title: 'Delegate task',
          name: 'task',
          linkedSessionIds: ['kilo-child-1'],
          rawInput: { description: 'Research API', prompt: 'Check endpoints', subagent_type: 'explore' }
        })
      )
    ).toMatchObject({ kind: 'subagent', description: 'Research API', sessionId: 'kilo-child-1' })

    expect(
      CanonicalToolCallSchema.parse(
        piAcpAdapter.projectToolCall?.({
          title: 'Edit file',
          name: 'edit',
          rawInput: { path: '/repo/p.ts', edits: [{ oldText: 'x', newText: 'y' }] }
        })
      )
    ).toMatchObject({ kind: 'multi_edit', filePath: '/repo/p.ts', edits: [{ oldString: 'x', newString: 'y' }] })

    expect(
      piAcpAdapter.projectToolCall?.({
        title: 'Unknown custom MCP',
        name: 'mcp__custom__tool',
        rawInput: {}
      })
    ).toBeUndefined()
  })

  it('supports Kimi 2.9.0 tools, initialTitle subagent upgrades, linkedSessionIds, and question permissions', () => {
    expect(
      CanonicalToolCallSchema.parse(
        kimiAcpAdapter.projectToolCall?.({
          title: 'Inspect module',
          initialTitle: 'Agent',
          kind: 'other',
          linkedSessionIds: ['kimi-session:agent-0'],
          rawInput: { prompt: 'Inspect repo A', subagent_type: 'explore', model: 'kimi-code/k3' }
        })
      )
    ).toMatchObject({
      kind: 'subagent',
      title: 'Inspect module',
      prompt: 'Inspect repo A',
      subagentType: 'explore',
      model: 'kimi-code/k3',
      sessionId: 'kimi-session:agent-0'
    })

    expect(
      CanonicalToolCallSchema.parse(
        kimiAcpAdapter.projectToolCall?.({
          title: 'Read README',
          initialTitle: 'Read',
          rawInput: { file_path: '/repo/README.md', offset: 1, limit: 50 }
        })
      )
    ).toMatchObject({ kind: 'read', filePath: '/repo/README.md', offset: 1, limit: 50 })

    expect(
      CanonicalToolCallSchema.parse(
        kimiAcpAdapter.projectToolCall?.({
          title: 'Replace text',
          name: 'StrReplaceFile',
          rawInput: { path: '/repo/k.ts', edit: { old: '1', new: '2', replace_all: true } }
        })
      )
    ).toMatchObject({ kind: 'edit', filePath: '/repo/k.ts', oldString: '1', newString: '2', replaceAll: true })

    expect(
      CanonicalToolCallSchema.parse(
        kimiAcpAdapter.projectToolCall?.({
          title: 'TodoList',
          initialTitle: 'TodoList',
          rawInput: { todos: [{ content: 'Audit ACP', status: 'in_progress' }] }
        })
      )
    ).toMatchObject({ kind: 'todo_write', todos: [{ content: 'Audit ACP', status: 'in_progress' }] })

    const question = kimiAcpAdapter.permissionQuestion?.({
      sessionId: 'kimi-session',
      toolCall: {
        toolCallId: 'q-1',
        title: 'Choose option',
        rawInput: { question: 'Which database?' }
      },
      options: [
        { optionId: 'q0_opt_0', name: 'SQLite', kind: 'allow_once' },
        { optionId: 'q0_opt_1', name: 'Postgres', kind: 'allow_once' },
        { optionId: 'q0_skip', name: 'Skip', kind: 'reject_once' }
      ]
    })
    expect(question).toMatchObject({
      text: 'Which database?',
      allowCustomAnswer: false,
      options: [
        { id: 'q0_opt_0', label: 'SQLite' },
        { id: 'q0_opt_1', label: 'Postgres' }
      ]
    })
    expect(question?.optionIdFor('Postgres')).toBe('q0_opt_1')
  })

  it('projects Hermes, OMP, CodeBuddy, Kiro, Cline, Copilot, Amp, and Factory tools cleanly', () => {
    expect(
      CanonicalToolCallSchema.parse(
        hermesPreset.protocol.projectToolCall?.({
          title: 'Delegate research',
          name: 'delegate_task',
          linkedSessionIds: ['hermes-child-1'],
          rawInput: { goal: 'Check logs', description: 'Log check', toolset: 'terminal', model: 'claude-sonnet' }
        })
      )
    ).toMatchObject({
      kind: 'subagent',
      description: 'Log check',
      prompt: 'Check logs',
      subagentType: 'terminal',
      model: 'claude-sonnet',
      sessionId: 'hermes-child-1'
    })

    expect(
      CanonicalToolCallSchema.parse(
        ompAcpAdapter.projectToolCall?.({
          title: 'Read file',
          name: 'read',
          rawInput: { path: '/repo/o.ts', offset: 5, limit: 15 }
        })
      )
    ).toMatchObject({ kind: 'read', filePath: '/repo/o.ts', offset: 5, limit: 15 })

    expect(
      CanonicalToolCallSchema.parse(
        codeBuddyPreset.protocol.projectToolCall?.({
          title: 'Defer Read',
          name: 'DeferExecuteTool',
          rawInput: { toolName: 'Bash', input: { command: 'pnpm test' } }
        })
      )
    ).toMatchObject({ kind: 'shell', command: 'pnpm test' })

    expect(
      CanonicalToolCallSchema.parse(
        kiroAcpAdapter.projectToolCall?.({
          title: 'Execute shell',
          name: 'execute_bash',
          rawInput: { command: 'git status', cwd: '/repo' }
        })
      )
    ).toMatchObject({ kind: 'shell', command: 'git status', cwd: '/repo' })

    expect(
      CanonicalToolCallSchema.parse(
        clinePreset.protocol.projectToolCall?.({
          title: 'Search files',
          name: 'search_files',
          rawInput: { regex: 'subagent', path: '/repo/src', file_pattern: '*.ts' }
        })
      )
    ).toMatchObject({ kind: 'grep', pattern: 'subagent', path: '/repo/src', glob: '*.ts' })

    expect(
      CanonicalToolCallSchema.parse(
        copilotAcpAdapter.projectToolCall?.({
          title: 'View lines',
          name: 'view',
          rawInput: { path: '/repo/c.ts', view_range: [10, 19] }
        })
      )
    ).toMatchObject({ kind: 'read', filePath: '/repo/c.ts', offset: 10, limit: 10 })

    expect(
      CanonicalToolCallSchema.parse(
        ampAcpAdapter.projectToolCall?.({
          title: 'Consult oracle',
          name: 'oracle',
          linkedSessionIds: ['amp-child-1'],
          rawInput: { task: 'Audit concurrency' }
        })
      )
    ).toMatchObject({
      kind: 'subagent',
      description: 'Audit concurrency',
      prompt: 'Audit concurrency',
      subagentType: 'oracle',
      sessionId: 'amp-child-1'
    })

    expect(
      CanonicalToolCallSchema.parse(
        factoryAcpAdapter.projectToolCall?.({
          title: 'Edit config',
          name: 'Edit',
          rawInput: { file_path: '/repo/f.ts', old_str: 'a', new_str: 'b', change_all: true }
        })
      )
    ).toMatchObject({ kind: 'edit', filePath: '/repo/f.ts', oldString: 'a', newString: 'b', replaceAll: true })

    expect(
      CanonicalToolCallSchema.parse(
        kimiAcpAdapter.projectToolCall?.({
          title: 'Updating todo list',
          name: 'SetTodoList',
          rawInput: {
            todos: [
              { title: 'Step 1', status: 'done' },
              { title: 'Step 2', status: 'in_progress' }
            ]
          }
        })
      )
    ).toMatchObject({
      kind: 'todo_write',
      todos: [
        { content: 'Step 1', status: 'completed' },
        { content: 'Step 2', status: 'in_progress' }
      ]
    })

    expect(
      CanonicalToolCallSchema.parse(
        codeBuddyPreset.protocol.projectToolCall?.({
          title: 'TaskCreate',
          name: 'TaskCreate',
          rawInput: { subject: 'Read package.json', activeForm: 'Reading package.json', description: 'Details' }
        })
      )
    ).toMatchObject({
      kind: 'task_control',
      action: 'create',
      subject: 'Read package.json',
      description: 'Details'
    })

    expect(
      CanonicalToolCallSchema.parse(
        codeBuddyPreset.protocol.projectToolCall?.({
          title: 'TaskUpdate',
          name: 'TaskUpdate',
          rawInput: { taskId: '1', status: 'completed' }
        })
      )
    ).toMatchObject({
      kind: 'task_control',
      action: 'update',
      taskId: '1',
      statusValue: 'completed'
    })

    expect(
      CanonicalToolCallSchema.parse(
        minimaxPreset.protocol.projectToolCall?.({
          title: 'todowrite',
          name: 'todowrite',
          rawInput: {
            todos: [
              { content: 'Read package.json', status: 'in_progress', priority: 'high' },
              { content: 'Read README', status: 'completed', priority: 'medium' }
            ]
          }
        })
      )
    ).toMatchObject({
      kind: 'todo_write',
      todos: [
        { content: 'Read package.json', status: 'in_progress', priority: 'high' },
        { content: 'Read README', status: 'completed', priority: 'medium' }
      ]
    })
  })
})
