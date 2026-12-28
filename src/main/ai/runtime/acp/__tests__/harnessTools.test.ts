import { describe, expect, it, vi } from 'vitest'

import { projectAcpToolCall, type AcpToolCallState } from '@cherrystudio/agent-runtime-acp/tools'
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
import { CanonicalToolCallSchema, extractCanonicalWrittenPaths } from '@cherrystudio/agent-runtime/tools'
import { LOCAL_AGENT_PRESETS } from '@shared/data/presets/localAgents'

import { bindAcpHarness } from '../acpPresets'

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
          rawInput: {
            action: 'add',
            name: 'impl-controls',
            brief: 'Implement runtime controls',
            model: 'gemini-4-neon-high',
            workspace: 'share'
          },
          rawOutput:
            'Duration: 11s\n{"status":"added","name":"impl-controls","conversation_id":"2d48d069-83aa-4b06-b701-94674222832f","model_display_name":"Gemini Neon (High)"}'
        })
      )
    ).toMatchObject({
      kind: 'subagent',
      description: 'impl-controls',
      prompt: 'Implement runtime controls',
      subagentType: 'swarm',
      model: 'gemini-4-neon-high',
      sessionId: '2d48d069-83aa-4b06-b701-94674222832f',
      runInBackground: true
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'swarm',
          name: 'swarm',
          rawInput: { action: 'add', name: 'slice', brief: 'Audit slices', tasks: ['a', 'b'] }
        })
      )
    ).toMatchObject({
      kind: 'subagent',
      description: 'slice (×2)',
      prompt: 'Audit slices',
      subagentType: 'swarm',
      runInBackground: true
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'swarm',
          name: 'swarm',
          rawInput: { action: 'title', title: 'Audit workers' }
        })
      )
    ).toMatchObject({
      kind: 'generic',
      name: 'swarm',
      title: 'Audit workers',
      category: 'subagent',
      args: { title: 'Audit workers' }
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'swarm',
          name: 'swarm',
          rawInput: { action: 'status' }
        })
      )
    ).toMatchObject({ kind: 'subagent_control', action: 'list' })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'swarm',
          name: 'swarm',
          rawInput: { action: 'kill', name: 'foundation' },
          rawOutput: '{"status":"killed","name":"foundation","conversation_id":"59895b21-5e76-43ca-8085-63ec6e9cfb73"}'
        })
      )
    ).toMatchObject({
      kind: 'subagent_control',
      action: 'stop',
      targetLabel: 'foundation',
      targetIds: ['59895b21-5e76-43ca-8085-63ec6e9cfb73']
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'swarm',
          name: 'swarm',
          rawInput: { action: 'model', name: 'impl-controls', model: 'claude-opus-5-5-high' }
        })
      )
    ).toMatchObject({
      kind: 'generic',
      name: 'swarm',
      title: 'impl-controls → claude-opus-5-5-high',
      category: 'subagent'
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'post_message',
          name: 'post_message',
          rawInput: { text: '@impl-controls please rebase onto main' }
        })
      )
    ).toMatchObject({
      kind: 'subagent_control',
      action: 'message',
      targetLabel: '@impl-controls',
      message: '@impl-controls please rebase onto main'
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'swarm_wait',
          name: 'swarm_wait',
          rawInput: { since: 12, mentions_only: true }
        })
      )
    ).toMatchObject({ kind: 'subagent_control', action: 'wait', targetLabel: '#12' })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'read_board',
          name: 'read_board',
          rawInput: { since: 6 }
        })
      )
    ).toMatchObject({ kind: 'subagent_control', action: 'list', title: '#6' })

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

  it('natively adapts Cline replace_in_file SEARCH/REPLACE blocks and multi-diff ACP fallbacks', () => {
    const singleReplace = clinePreset.protocol.projectToolCall?.({
      title: 'Replace in a.ts',
      name: 'replace_in_file',
      rawInput: {
        path: '/repo/a.ts',
        diff: ['------- SEARCH', 'const a = 1', '=======', 'const a = 2', '+++++++ REPLACE'].join('\n')
      }
    })
    expect(CanonicalToolCallSchema.parse(singleReplace)).toMatchObject({
      kind: 'edit',
      filePath: '/repo/a.ts',
      oldString: 'const a = 1',
      newString: 'const a = 2'
    })

    const multiReplace = clinePreset.protocol.projectToolCall?.({
      title: 'Replace blocks in b.ts',
      name: 'replace_in_file',
      rawInput: {
        path: '/repo/b.ts',
        diff: [
          '<<<<<<< SEARCH',
          'const x = 1',
          '=======',
          'const x = 2',
          '>>>>>>> REPLACE',
          '',
          '<<<<<<< SEARCH',
          'const y = 3',
          '=======',
          'const y = 4',
          '>>>>>>> REPLACE'
        ].join('\n')
      }
    })
    expect(CanonicalToolCallSchema.parse(multiReplace)).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/b.ts',
      edits: [
        { oldString: 'const x = 1', newString: 'const x = 2' },
        { oldString: 'const y = 3', newString: 'const y = 4' }
      ]
    })

    const acpMultiDiff = clinePreset.protocol.projectToolCall?.({
      title: 'Replace via ACP blocks',
      name: 'replace_in_file',
      content: [
        { type: 'diff', path: '/repo/c.ts', oldText: 'one', newText: 'ONE' },
        { type: 'diff', path: '/repo/c.ts', oldText: 'two', newText: 'TWO' }
      ]
    })
    expect(CanonicalToolCallSchema.parse(acpMultiDiff)).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/c.ts',
      edits: [
        { oldString: 'one', newString: 'ONE' },
        { oldString: 'two', newString: 'TWO' }
      ]
    })
  })

  it('natively adapts Hermes patch formats (replace mode, V4A single/multi-file, unified diff, and ACP diff)', () => {
    expect(
      CanonicalToolCallSchema.parse(
        hermesPreset.protocol.projectToolCall?.({
          title: 'Replace in script.py',
          name: 'patch',
          rawInput: { path: '/repo/script.py', old_string: 'x = 1', new_string: 'x = 2' }
        })
      )
    ).toMatchObject({ kind: 'edit', filePath: '/repo/script.py', oldString: 'x = 1', newString: 'x = 2' })

    const v4aSingleMultiHunk = hermesPreset.protocol.projectToolCall?.({
      title: 'Update app.py',
      name: 'patch',
      rawInput: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /repo/app.py',
          '@@ def greet():',
          '-    return "hi"',
          '+    return "hello"',
          '@@ -40,2 +40,2 @@',
          '-VERSION = 1',
          '+VERSION = 2',
          '*** End Patch'
        ].join('\n')
      }
    })
    const parsedSingleV4a = CanonicalToolCallSchema.parse(v4aSingleMultiHunk)
    expect(parsedSingleV4a).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/app.py',
      edits: [
        { oldString: '    return "hi"', newString: '    return "hello"' },
        { oldString: 'VERSION = 1', newString: 'VERSION = 2', oldStartLine: 40, newStartLine: 40 }
      ]
    })
    if (parsedSingleV4a.kind === 'multi_edit') {
      expect(parsedSingleV4a.edits[0].oldStartLine).toBeUndefined()
      expect(parsedSingleV4a.edits[0].newStartLine).toBeUndefined()
    }

    const v4aMultiFile = hermesPreset.protocol.projectToolCall?.({
      title: 'Apply multi-file patch',
      name: 'patch',
      rawInput: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /repo/a.ts',
          '@@ -1 +1 @@',
          '-old a',
          '+new a',
          '*** Add File: /repo/created.ts',
          '+export const created = true',
          '*** Delete File: /repo/obsolete.ts',
          '-export const obsolete = true',
          '*** End Patch'
        ].join('\n')
      }
    })
    const parsedMultiV4a = CanonicalToolCallSchema.parse(v4aMultiFile)
    expect(parsedMultiV4a).toMatchObject({
      kind: 'generic',
      category: 'file',
      writtenPaths: ['/repo/a.ts', '/repo/created.ts'],
      blocks: [
        { type: 'diff', path: '/repo/a.ts', oldText: 'old a', newText: 'new a', oldStartLine: 1, newStartLine: 1 },
        { type: 'diff', path: '/repo/created.ts', newText: 'export const created = true', newStartLine: 1 },
        {
          type: 'diff',
          path: '/repo/obsolete.ts',
          oldText: 'export const obsolete = true',
          newText: '',
          oldStartLine: 1
        }
      ]
    })
    expect(extractCanonicalWrittenPaths(parsedMultiV4a)).toEqual(['/repo/a.ts', '/repo/created.ts'])

    const unifiedPatch = hermesPreset.protocol.projectToolCall?.({
      title: 'Unified patch',
      name: 'patch',
      rawInput: {
        path: '/repo/u.ts',
        patch: [
          '@@ -2,2 +2,2 @@',
          '-const a = 1',
          '+const a = 2',
          '@@ -15,2 +15,2 @@',
          '-const b = 1',
          '+const b = 2'
        ].join('\n')
      }
    })
    expect(CanonicalToolCallSchema.parse(unifiedPatch)).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/u.ts',
      edits: [
        { oldString: 'const a = 1', newString: 'const a = 2', oldStartLine: 2, newStartLine: 2 },
        { oldString: 'const b = 1', newString: 'const b = 2', oldStartLine: 15, newStartLine: 15 }
      ]
    })

    expect(
      CanonicalToolCallSchema.parse(
        hermesPreset.protocol.projectToolCall?.({
          title: 'Hermes ACP diff',
          name: 'patch',
          content: [
            { type: 'diff', path: '/repo/h.ts', oldText: 'a', newText: 'b' },
            { type: 'diff', path: '/repo/h.ts', oldText: 'c', newText: 'd' }
          ]
        })
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/h.ts',
      edits: [
        { oldString: 'a', newString: 'b' },
        { oldString: 'c', newString: 'd' }
      ]
    })

    const unifiedWithMarkers = hermesPreset.protocol.projectToolCall?.({
      title: 'Unified patch with -- and ++ content lines',
      name: 'patch',
      rawInput: {
        path: '/repo/query.sql',
        patch: [
          'diff --git a/query.sql b/query.sql',
          'index 1111111..2222222 100644',
          '--- a/query.sql',
          '+++ b/query.sql',
          '@@ -1,3 +1,3 @@',
          ' SELECT 1',
          '--- old comment',
          '+++ count',
          ' FROM items',
          'diff --git a/query.sql b/query.sql',
          'index 2222222..3333333 100644',
          '--- a/query.sql',
          '+++ b/query.sql',
          '@@ -10,1 +10,1 @@',
          '--- tail',
          '+++ next',
          '--- a/query.sql',
          '+++ b/query.sql',
          '@@ -20,1 +20,1 @@',
          '-a',
          '+b'
        ].join('\n')
      }
    })
    expect(CanonicalToolCallSchema.parse(unifiedWithMarkers)).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/query.sql',
      edits: [
        {
          oldString: 'SELECT 1\n-- old comment\nFROM items',
          newString: 'SELECT 1\n++ count\nFROM items',
          oldStartLine: 1,
          newStartLine: 1
        },
        {
          oldString: '-- tail',
          newString: '++ next',
          oldStartLine: 10,
          newStartLine: 10
        },
        {
          oldString: 'a',
          newString: 'b',
          oldStartLine: 20,
          newStartLine: 20
        }
      ]
    })
  })

  it('natively adapts Antigravity StartLine/EndLine coordinates, Kimi/Kiro/OpenCode multi-diff ACP fallbacks', () => {
    const agyExact = CanonicalToolCallSchema.parse(
      antigravityPreset.protocol.projectToolCall?.({
        title: 'Edit exact span',
        name: 'replace_file_content',
        rawInput: {
          TargetFile: '/repo/exact.ts',
          StartLine: 12,
          EndLine: 13,
          TargetContent: 'line 12\nline 13',
          ReplacementContent: 'line 12 updated\nline 13',
          AllowMultiple: false
        }
      })
    )
    expect(agyExact).toMatchObject({
      kind: 'edit',
      filePath: '/repo/exact.ts',
      oldStartLine: 12,
      newStartLine: 12
    })

    const agyWideWindow = CanonicalToolCallSchema.parse(
      antigravityPreset.protocol.projectToolCall?.({
        title: 'Edit wide window',
        name: 'replace_file_content',
        rawInput: {
          TargetFile: '/repo/wide.ts',
          StartLine: 1,
          EndLine: 50,
          TargetContent: 'single line',
          ReplacementContent: 'updated line',
          AllowMultiple: false
        }
      })
    )
    expect(agyWideWindow).toMatchObject({ kind: 'edit', filePath: '/repo/wide.ts' })
    if (agyWideWindow.kind === 'edit') {
      expect(agyWideWindow.oldStartLine).toBeUndefined()
      expect(agyWideWindow.newStartLine).toBeUndefined()
    }

    const agyAllowMultiple = CanonicalToolCallSchema.parse(
      antigravityPreset.protocol.projectToolCall?.({
        title: 'Edit allow multiple',
        name: 'replace_file_content',
        rawInput: {
          TargetFile: '/repo/multi.ts',
          StartLine: 5,
          EndLine: 5,
          TargetContent: 'foo',
          ReplacementContent: 'bar',
          AllowMultiple: true
        }
      })
    )
    if (agyAllowMultiple.kind === 'edit') {
      expect(agyAllowMultiple.oldStartLine).toBeUndefined()
      expect(agyAllowMultiple.newStartLine).toBeUndefined()
    }

    const agyShiftedMulti = CanonicalToolCallSchema.parse(
      antigravityPreset.protocol.projectToolCall?.({
        title: 'Multi edit exact spans',
        name: 'multi_replace_file_content',
        rawInput: {
          TargetFile: '/repo/shifted.ts',
          ReplacementChunks: [
            {
              StartLine: 10,
              EndLine: 11,
              TargetContent: 'a\nb',
              ReplacementContent: 'a\nb\nc\nd',
              AllowMultiple: false
            },
            {
              StartLine: 30,
              EndLine: 31,
              TargetContent: 'x\ny',
              ReplacementContent: 'X\nY',
              AllowMultiple: false
            }
          ]
        }
      })
    )
    expect(agyShiftedMulti).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/shifted.ts',
      edits: [
        { oldString: 'a\nb', newString: 'a\nb\nc\nd', oldStartLine: 10, newStartLine: 10 },
        { oldString: 'x\ny', newString: 'X\nY', oldStartLine: 30, newStartLine: 32 }
      ]
    })

    expect(
      CanonicalToolCallSchema.parse(
        antigravityPreset.protocol.projectToolCall?.({
          title: 'Antigravity ACP fallback',
          name: 'replace_file_content',
          content: [
            { type: 'diff', path: '/repo/agy.ts', oldText: 'one', newText: 'ONE' },
            { type: 'diff', path: '/repo/agy.ts', oldText: 'two', newText: 'TWO' }
          ]
        })
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/agy.ts',
      edits: [
        { oldString: 'one', newString: 'ONE' },
        { oldString: 'two', newString: 'TWO' }
      ]
    })

    expect(
      CanonicalToolCallSchema.parse(
        kimiAcpAdapter.projectToolCall?.({
          title: 'Kimi multi diff',
          name: 'StrReplaceFile',
          content: [
            { type: 'diff', path: '/repo/k.ts', oldText: '1', newText: '2' },
            { type: 'diff', path: '/repo/k.ts', oldText: '3', newText: '4' }
          ]
        })
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/k.ts',
      edits: [
        { oldString: '1', newString: '2' },
        { oldString: '3', newString: '4' }
      ]
    })

    expect(
      CanonicalToolCallSchema.parse(
        kiroAcpAdapter.projectToolCall?.({
          title: 'Kiro create file',
          name: 'fs_write',
          content: [{ type: 'diff', path: '/repo/new.ts', oldText: null, newText: 'export const n = 1\n' }]
        })
      )
    ).toMatchObject({
      kind: 'write',
      filePath: '/repo/new.ts',
      content: 'export const n = 1\n'
    })

    expect(
      CanonicalToolCallSchema.parse(
        kiroAcpAdapter.projectToolCall?.({
          title: 'Kiro multi diff',
          name: 'fs_write',
          content: [
            { type: 'diff', path: '/repo/kiro.ts', oldText: 'a', newText: 'b' },
            { type: 'diff', path: '/repo/kiro.ts', oldText: 'c', newText: 'd' }
          ]
        })
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/kiro.ts',
      edits: [
        { oldString: 'a', newString: 'b' },
        { oldString: 'c', newString: 'd' }
      ]
    })

    expect(
      CanonicalToolCallSchema.parse(
        openCodeAcpAdapter.projectToolCall?.({
          title: 'OpenCode ACP diff',
          name: 'edit',
          content: [
            { type: 'diff', path: '/repo/oc.ts', oldText: 'p', newText: 'P' },
            { type: 'diff', path: '/repo/oc.ts', oldText: 'q', newText: 'Q' }
          ]
        })
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/oc.ts',
      edits: [
        { oldString: 'p', newString: 'P' },
        { oldString: 'q', newString: 'Q' }
      ]
    })
  })
})

describe('ACP file results', () => {
  const path = '/repo/a.ts'
  it.each(LOCAL_AGENT_PRESETS.filter((preset) => preset.protocol === 'acp'))(
    'projects standard ACP file snapshots for $id',
    ({ id }) => {
      const adapter = bindAcpHarness(id, vi.fn(), { args: [], env: {} })
      const project = (oldText: string | null) => {
        const tool: AcpToolCallState = {
          title: 'Change file',
          kind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path, oldText, newText: 'keep\nnew' }]
        }
        return projectAcpToolCall(tool, 'saved', adapter?.projectToolCall?.(tool, 'saved'))
      }
      expect(project(null)).toMatchObject({ kind: 'write', filePath: path, created: true, content: 'keep\nnew' })
      expect(project('keep\nold')).toMatchObject({
        kind: 'edit',
        filePath: path,
        oldString: 'keep\nold',
        newString: 'keep\nnew',
        newStartLine: 1
      })
    }
  )

  const grok = createGrokAcpAdapter({
    ask: async () => ({ outcome: 'cancelled' }),
    reviewPlan: async () => ({ approved: true })
  })

  const camel = { path, oldString: '960', newString: '1024' }
  const text = { path, oldText: '960', newText: '1024' }
  const short = { path, old_str: '960', new_str: '1024' }
  const snake = { path, old_string: '960', new_string: '1024' }
  const target = { TargetFile: path, TargetContent: '960', ReplacementContent: '1024' }
  const single = { path, edit: { old: '960', new: '1024' } }
  const adapters = [
    ['OpenCode', openCodeAcpAdapter, 'write', 'edit', camel],
    ['Kilo', kiloAcpAdapter, 'write', 'edit', camel],
    ['Pi', piAcpAdapter, 'write', 'edit', text],
    ['Amp', ampAcpAdapter, 'create_file', 'edit_file', short],
    ['Antigravity', antigravityPreset.protocol, 'write_file', 'replace_file_content', target],
    ['Cline', clinePreset.protocol, 'write_to_file', 'replace_in_file', snake],
    ['CodeBuddy', codeBuddyPreset.protocol, 'Write', 'Edit', snake],
    ['Copilot', copilotAcpAdapter, 'create', 'edit', short],
    ['DeepSeek', dshAcpAdapter, 'write', 'edit', snake],
    ['Factory', factoryAcpAdapter, 'Create', 'Edit', short],
    ['Grok', grok, 'write_file', 'replace', snake],
    ['Hermes', hermesPreset.protocol, 'write_file', 'patch', snake],
    ['Kimi', kimiAcpAdapter, 'Write', 'Edit', single],
    ['Kiro', kiroAcpAdapter, 'fs_write', 'fs_write', short],
    ['OMP', ompAcpAdapter, 'write', 'edit', text],
    ['Qwen', createQwenAcpAdapter(), 'write_file', 'replace', snake]
  ] as const

  it.each(adapters)('locates the recorded replacement for %s', (_, adapter, _write, name, rawInput) => {
    const tool: AcpToolCallState = {
      name,
      title: name,
      kind: 'edit',
      status: 'completed',
      locations: [{ path }],
      rawInput,
      content: [{ type: 'diff', path, oldText: 'keep\r\nwidth = 960\r\nend', newText: 'keep\r\nwidth = 1024\r\nend' }]
    }
    expect(projectAcpToolCall(tool, 'saved', adapter.projectToolCall?.(tool, 'saved'))).toMatchObject({
      kind: 'edit',
      filePath: path,
      oldString: '960',
      newString: '1024',
      oldStartLine: 2,
      newStartLine: 2
    })
  })

  it.each(adapters)('keeps creation and overwrite evidence for %s', (_, adapter, name) => {
    for (const oldText of [null, '', 'old']) {
      const tool: AcpToolCallState = {
        title: name,
        name,
        status: 'completed',
        locations: [{ path: '/repo/a.ts' }],
        rawInput: { path: 'a.ts', content: 'requested' },
        content: [{ type: 'diff', path: 'a.ts', oldText, newText: 'written' }]
      }
      const call = projectAcpToolCall(tool, 'saved', adapter.projectToolCall?.(tool, 'saved'))
      const write = CanonicalToolCallSchema.parse(call)
      expect(write).toMatchObject({ kind: 'write', filePath: '/repo/a.ts', content: 'written' })
      if (oldText === null) expect(write).toHaveProperty('created', true)
      else {
        expect(write).not.toHaveProperty('created')
        expect(write).toHaveProperty('hunks', [{ oldString: oldText, newString: 'written' }])
      }
    }
  })

  it('keeps native Antigravity coordinates and skips AllowMultiple even with a matching snapshot', () => {
    const project = (args: Record<string, unknown>) => {
      const tool: AcpToolCallState = {
        title: 'replace_file_content',
        status: 'completed',
        rawInput: { TargetFile: path, TargetContent: 'old', ReplacementContent: 'new', ...args },
        content: [{ type: 'diff', path, oldText: 'keep\nold', newText: 'keep\nnew' }]
      }
      return projectAcpToolCall(tool, undefined, antigravityPreset.protocol.projectToolCall?.(tool))
    }
    expect(project({ StartLine: 18, EndLine: 18 })).toMatchObject({ oldStartLine: 18, newStartLine: 18 })
    expect(project({ AllowMultiple: true })).not.toHaveProperty('newStartLine')
  })

  it('uses the sole diff as the target when the harness only supplies the operation', () => {
    const tool: AcpToolCallState = {
      title: 'write',
      status: 'completed',
      content: [{ type: 'diff', path: '/repo/new.ts', newText: 'new' }]
    }
    expect(projectAcpToolCall(tool, undefined, openCodeAcpAdapter.projectToolCall?.(tool))).toMatchObject({
      kind: 'write',
      filePath: '/repo/new.ts',
      created: true,
      content: 'new'
    })
  })

  it('does not count an unrelated or ambiguous snapshot', () => {
    const diff = { type: 'diff' as const, path: 'a.ts', oldText: null, newText: 'written' }
    const other = { ...diff, path: 'b.ts' }
    for (const content of [[other], [diff, other], []]) {
      const tool: AcpToolCallState = {
        title: 'write',
        status: 'completed',
        rawInput: { path: 'a.ts', content: 'requested' },
        content
      }
      const write = projectAcpToolCall(tool, undefined, piAcpAdapter.projectToolCall?.(tool))
      expect(write).toMatchObject({ kind: 'write', filePath: 'a.ts', content: 'requested' })
      expect(write).not.toHaveProperty('created')
      expect(write).not.toHaveProperty('hunks')
    }
  })
})

describe('OpenCode ACP file receipts', () => {
  const filePath = '/repo/src/settings.ts'
  const output = { metadata: { truncated: false } }

  it.each([
    ['Created file successfully: src/settings.ts', true],
    ['Wrote file successfully: src/settings.ts', false],
    ['Created file successfully: other/settings.ts', false]
  ] as const)('recognizes only an explicit matching creation receipt: %s', (text, created) => {
    const call = openCodeAcpAdapter.projectToolCall?.(
      {
        title: 'write',
        status: 'completed',
        locations: [{ path: filePath }],
        rawInput: { path: filePath, content: 'one\ntwo' },
        rawOutput: output,
        content: [{ type: 'content', content: { type: 'text', text } }]
      },
      output
    )
    expect(call).toMatchObject({ kind: 'write', filePath, content: 'one\ntwo', output })
    if (created) expect(call).toHaveProperty('created', true)
    else expect(call).not.toHaveProperty('created')
  })

  it('locates a single replacement inside the completed file snapshot without expanding the stored edit', () => {
    const edit = { oldString: '960', newString: '1024' }
    const tool: AcpToolCallState = {
      title: 'edit',
      status: 'completed',
      rawInput: { path: filePath, ...edit },
      content: [
        { type: 'content', content: { type: 'text', text: 'Edited src/settings.ts (1 replacement)' } },
        { type: 'diff', path: filePath, oldText: 'keep\r\nwidth = 960\r\nend', newText: 'keep\r\nwidth = 1024\r\nend' }
      ]
    }
    expect(projectAcpToolCall(tool, output, openCodeAcpAdapter.projectToolCall?.(tool, output))).toMatchObject({
      kind: 'edit',
      filePath,
      ...edit,
      oldStartLine: 2,
      newStartLine: 2
    })
    const unrelated = { ...tool, rawInput: { path: filePath, oldString: 'keep', newString: 'different' } }
    expect(
      projectAcpToolCall(unrelated, output, openCodeAcpAdapter.projectToolCall?.(unrelated, output))
    ).not.toHaveProperty('newStartLine')
  })
})

describe('file results reported by native ACP harnesses', () => {
  const path = '/repo/settings.ts'
  const patch = `--- ${path}\n+++ ${path}\n@@ -8,2 +8,2 @@\n keep\n-old\n+new\n`
  function project(id: string, fields: Partial<AcpToolCallState>) {
    const tool: AcpToolCallState = {
      title: 'edit',
      kind: 'edit',
      status: 'completed',
      locations: [{ path }],
      ...fields
    }
    const harness = bindAcpHarness(id, vi.fn(), { args: [], env: {} })
    const output = tool.rawOutput ?? tool.content
    return CanonicalToolCallSchema.parse(projectAcpToolCall(tool, output, harness?.projectToolCall?.(tool, output)))
  }
  it.each(['kilo', 'minimax', 'openclaw'])('uses the matching %s result patch ahead of a fragment', (id) => {
    const rawInput = { filePath: path, oldString: 'old', newString: 'new' }
    const result = (text: string) =>
      id === 'kilo' ? { metadata: { filediff: { file: path, patch: text } } } : { details: { patch: text } }
    const content = [{ type: 'diff' as const, path, oldText: 'old', newText: 'new' }]
    expect(project(id, { rawInput, content, rawOutput: result(patch) })).toMatchObject({
      kind: 'edit',
      filePath: path,
      hunks: [{ newStartLine: 8, oldString: 'keep\nold', newString: 'keep\nnew' }]
    })
    for (const invalid of [patch.replaceAll(path, '/other'), patch.slice(0, -5), patch + patch]) {
      const edit = project(id, { rawInput, content, rawOutput: result(invalid) })
      expect(edit).not.toHaveProperty('hunks')
      expect(edit).not.toHaveProperty('newStartLine')
    }
  })
  it('uses Vibe previous content and occurrence coordinates even with misleading ACP diffs', () => {
    const content = [{ type: 'diff' as const, path, oldText: null, newText: 'new' }]
    const write = { content, _meta: { tool_name: 'write_file' }, rawInput: { content: 'new', filePath: path } }
    const output = { filePath: path, content: 'new', fileExisted: true }
    expect(project('mistral-vibe', { ...write, rawOutput: { ...output, previousContent: 'old' } })).toMatchObject({
      kind: 'write',
      hunks: [{ oldString: 'old', newString: 'new' }]
    })
    expect(project('mistral-vibe', { ...write, rawOutput: output })).toMatchObject({ kind: 'write', created: false })
    expect(
      project('mistral-vibe', {
        _meta: { tool_name: 'edit' },
        rawOutput: { file: path, occurrences: [{ startLine: 5, newStartLine: 7, oldText: 'old', newText: 'new' }] }
      })
    ).toMatchObject({ kind: 'edit', oldStartLine: 5, newStartLine: 7 })
  })
  it('distinguishes complete Command Code receipts from partial or ambiguous snippets', () => {
    const from = (snippet: string) =>
      project('command-code', {
        rawInput: { file_path: path, old_string: 'old', new_string: 'new' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: `Edited ${path} (1 replacement)\n\nSnippet (lines 1-2 of ${snippet}` }
          }
        ]
      })
    expect(from('2):\n1\tkeep\n2\tnew')).toMatchObject({ newStartLine: 2 })
    for (const snippet of ['3):\n1\tkeep\n2\tnew', '2):\n1\tnew\n2\tnew', '2):\n1\tkeep\n3\tnew'])
      expect(from(snippet)).not.toHaveProperty('newStartLine')
  })
  it('reads Amp JSON ranges and ignores inconsistent spans', () => {
    const edit = (end: number) =>
      project('amp-acp', {
        title: 'edit_file',
        rawInput: { path, old_str: 'a', new_str: 'b\nc' },
        rawOutput: JSON.stringify({ lineRange: [4, end] })
      })
    expect(edit(5)).toMatchObject({ newStartLine: 4 })
    expect(edit(4)).not.toHaveProperty('newStartLine')
  })
  it('maps Cline patch inputs without treating a context-free hunk as line one', () => {
    const call = project('cline', {
      title: 'apply_patch: {...}',
      kind: 'other',
      rawInput: { input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-old\n+new\n*** End Patch` }
    })
    expect(call).toMatchObject({ kind: 'edit', filePath: path, oldString: 'old', newString: 'new' })
    expect(call).not.toHaveProperty('newStartLine')
  })
  it('recognizes Goose file operations without a kind and distinguishes overwrites', () => {
    const write = (verb: string) =>
      project('goose', {
        kind: undefined,
        _meta: { goose: { toolCall: { toolName: 'write' } } },
        rawInput: { path, content: 'a' },
        content: [{ type: 'content', content: { type: 'text', text: `${verb} ${path} (1 line)` } }]
      })
    expect(write('Created')).toMatchObject({ kind: 'write', filePath: path, created: true })
    expect(write('Wrote')).not.toHaveProperty('created')
  })
})
