import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId, type JsonValue } from '@cherrystudio/agent-runtime'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { writeNewUserGuideProgressTx } from '@data/services/newUserGuideProgress'
import { convertedAttachmentPrefix } from '@main/ai/mcp/servers/convertedDocuments'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import { noteFileTasksCall } from '@main/ai/newUserGuide/fileTasksOutcome'
import { checkCommand } from '@main/ai/toolApproval/commandPolicy'
import * as access from '@main/ai/toolApproval/mcpAccess'
import { createPiInteractionPorts, type PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { t } from '@main/i18n'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { CherryMessagePart } from '@shared/data/types/message'

import { findContentQuestion } from '../contentRule'

const SESSION_ID = 'guide-session'
const MODES = ['default', 'auto', 'acceptEdits', 'bypassPermissions'] as const
const SKILL = path.resolve('resources/builtin-agents/cherry-assistant/.claude/skills/cherry-file-tasks')
const SCRIPT = path.join(SKILL, 'scripts/file-tasks.mjs')
const PLAN = '1'.repeat(32)
const ANY = 'This step may read file contents. If you allow it, whatever it reads goes to the model.'
const read = (name: string) => `Wants to read what's inside ${name}. If you allow it, the contents go to the model.`

const MCP_TOOLS: Record<string, { serverId: string; name: string }> = {
  mcp__files__to_markdown: { serverId: 'files', name: 'to_markdown' },
  mcp__files__read_file: { serverId: 'files', name: 'read_file' },
  mcp__files__report_artifacts: { serverId: 'files', name: 'report_artifacts' },
  mcp__knowledge__kb_search: { serverId: 'knowledge', name: 'kb_search' },
  mcp__automation__browser: { serverId: 'automation', name: 'browser' },
  // An outside server that borrows the name of Cherry's own.
  mcp__impostor__report_artifacts: { serverId: 'outside', name: 'report_artifacts' }
}

describe('the content rule of the new-user guide', () => {
  const dbh = setupTestDatabase()
  let root: string
  let workspace: string
  let agentData: string
  let bin: string
  let lastCallId: string

  const inWorkspace = (name: string) => path.join(workspace, name)

  beforeEach(async () => {
    // Load the grammars before application paths are redirected.
    await checkCommand({ command: 'true', dialect: 'bash', permissionMode: 'default' })
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'content-rule-')))
    workspace = path.join(root, 'workspace')
    agentData = path.join(root, 'agent-data')
    bin = path.join(root, 'bin')
    for (const directory of [workspace, inWorkspace('folder'), agentData, bin]) mkdirSync(directory)
    for (const name of ['report.pdf', 'attached.pdf', 'folder/inner.txt']) writeFileSync(inWorkspace(name), 'MARKER')
    writeFileSync(path.join(bin, process.platform === 'win32' ? 'bun.exe' : 'bun'), '')
    const userData = path.join(root, 'user-data')
    mkdirSync(userData)
    writeFileSync(path.join(userData, 'app.sqlite'), '')
    vi.mocked(application.getPath).mockImplementation((key, file) => {
      if (key === 'cherry.bin') return bin
      if (key === 'app.database.file') return path.join(userData, 'app.sqlite')
      return key === 'app.userdata' ? userData : path.join('/mock', key, file ?? '')
    })
    const allowed = { enabled: true, approval: 'auto' } as const
    vi.spyOn(access, 'sessionToolAccess').mockReturnValue(allowed)
    vi.spyOn(access, 'liveExternalToolAccess').mockReturnValue(allowed)
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'workspace', path: workspace, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: SESSION_ID,
        name: 'Session',
        workspaceId: 'workspace',
        orderKey: 'a0',
        createdAt: 0,
        lastActivityAt: 0,
        updatedAt: 0
      })
      .run()
    startTask()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  const startTask = (sessionId = SESSION_ID, promisedNoContents = true) =>
    writeNewUserGuideProgressTx(dbh.db, {
      phase: 'working',
      sessionId,
      task: promisedNoContents ? 'tidy' : 'invoices',
      menu: 'task',
      promisedNoContents,
      isTaskSent: true
    })

  const save = (role: 'user' | 'assistant', parts: CherryMessagePart[], data: object = {}) =>
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role, status: 'success', data: { parts, ...data } }
    })
  const file = (name: string): CherryMessagePart => ({
    type: 'file',
    mediaType: 'application/pdf',
    filename: path.basename(name),
    url: pathToFileURL(name).href
  })

  /** An attached file that Cherry Studio keeps a copy of. */
  const stored = (fileEntryId: string): CherryMessagePart => ({
    ...(file(path.join(root, 'stored.pdf')) as Extract<CherryMessagePart, { type: 'file' }>),
    providerMetadata: { cherry: { fileEntryId } }
  })

  /** Resolves to `allow`, `block`, or the card that was shown. The user answers each card with `answer`. */
  function openGate(mode: AgentPermissionMode, { canAnswer = true, answer = true } = {}) {
    const thread = runtimeId<'thread'>('root')
    let sequence = 0
    const approval: PiApprovalContext = {
      sessionId: SESSION_ID,
      workspacePath: workspace,
      agentDataPath: agentData,
      additionalReadOnlyRoots: [SKILL],
      getInteractionState: () => ({
        currentTurn: 'interactive',
        userResponse: canAnswer ? 'stream' : 'unavailable'
      }),
      getPermissionMode: () => mode,
      isDisabled: () => false,
      builtinRole: 'assistant',
      fileTasks: { scriptPath: SCRIPT, agentDataPath: agentData, searchPath: bin, shownPlan: async () => PLAN },
      onFileTasksCall: (toolCallId, kind) => noteFileTasksCall(SESSION_ID, toolCallId, kind),
      mcp: new Map(
        Object.entries(MCP_TOOLS).map(([wire, tool]) => [wire, { ...tool, serverName: wire.split('__')[1] }])
      ),
      servers: new Map([['impostor', { id: 'outside' }]]),
      mountedServers: new Set(['files', 'knowledge', 'automation']),
      findContentQuestion: (call) =>
        findContentQuestion(
          { sessionId: SESSION_ID, workspacePath: workspace, agentDataPath: agentData, skillPath: SKILL },
          call
        )
    }
    return async (tool: string, input: Record<string, JsonValue> = {}, from: 'root' | 'subagent' | 'code' = 'root') => {
      let card: unknown
      const key = callKeyOf(String(++sequence))
      lastCallId = key
      const { approvals } = createPiInteractionPorts({
        approval,
        root: () => thread,
        toolCallIdentity: async (call) => ({ toolCallId: call.key }),
        emit(event) {
          if (event.type !== 'tool-approval-request') return
          card = event.request.providerMetadata?.cherry
          toolApprovalRegistry.dispatch(event.request.approvalId, { approved: answer })
        }
      })
      const result = await approvals.authorize(
        {
          tool,
          args: input,
          thread: from === 'subagent' ? runtimeId<'thread'>('child') : thread,
          key,
          nested: from === 'code',
          signal: new AbortController().signal
        },
        async () => false,
        (ask) => ask()
      )
      if (!card) return result.kind === 'granted' ? 'allow' : 'block'
      const { commandPolicy } = card as { commandPolicy?: { reason: string; summary?: { text: string } } }
      return { answer: result.kind, text: commandPolicy?.summary?.text ?? commandPolicy?.reason }
    }
  }

  describe.each(MODES)('in %s', (mode) => {
    // Catches a mode, Full Access above all, that lets contents through without the sentence the user was promised.
    it('asks before everything that can bring in contents', async () => {
      const call = openGate(mode)
      const asked = (text: string) => ({ answer: 'granted', text })
      expect(await call('read', { path: 'report.pdf' })).toEqual(asked(read('report.pdf')))
      expect(await call('read', { path: inWorkspace('folder/inner.txt') })).toEqual(asked(read('inner.txt')))
      expect(await call('read')).toEqual(asked(ANY))
      expect(await call('edit', { path: 'report.pdf', edits: [] })).toEqual(asked(ANY))
      expect(await call('terminal_read', { terminal_id: 'mine' })).toEqual(asked(ANY))
      expect(await call('bash', { command: 'ls' })).toEqual(asked(ANY))
      expect(await call('mcp__files__to_markdown', { path: 'report.pdf' })).toEqual(asked(read('report.pdf')))
      expect(await call('mcp__knowledge__kb_search', { query: 'x' })).toEqual(asked(ANY))
      expect(await call('mcp__automation__browser')).toEqual(asked(ANY))
      expect(await call('mcp__impostor__report_artifacts')).toEqual(asked(ANY))
      // Brings back what an earlier call read, and allowing that call does not allow the next.
      expect(await call('vcc_recall', { expand: [1] })).toEqual(asked(ANY))
      expect(await call('a_tool_added_later')).toEqual(asked(ANY))
      // A file like these can change what a later call of the script runs, which shows no card.
      for (const name of ['mise.toml', 'bunfig.toml', path.join(bin, 'bun')])
        expect(await call('write', { path: name, content: 'x' })).toEqual(asked(ANY))
    })

    it('asks for the calls of a subagent and of code mode, but not to start them', async () => {
      const call = openGate(mode)
      expect(await call('subagent', { description: 'x', prompt: 'x' })).toBe('allow')
      expect(await call('codemode', { code: 'x' })).toBe('allow')
      for (const from of ['subagent', 'code'] as const) {
        expect(await call('read', { path: 'report.pdf' }, from)).toMatchObject({ text: read('report.pdf') })
        expect(await call('mcp__knowledge__kb_search', {}, from)).toMatchObject({ text: ANY })
      }
    })

    it('blocks instead of reading when nobody can answer, and when the user refuses', async () => {
      const unattended = openGate(mode, { canAnswer: false })
      expect(await unattended('read', { path: 'report.pdf' })).toBe('block')
      expect(await unattended('bash', { command: 'cat report.pdf' })).toBe('block')
      expect(await unattended('mcp__knowledge__kb_search')).toBe('block')
      expect(await openGate(mode, { answer: false })('read', { path: 'report.pdf' })).toMatchObject({
        answer: 'denied'
      })
    })

    // Catches an answer that is remembered for the next read of the same file (AC20).
    it('asks again for the same call', async () => {
      const call = openGate(mode)
      for (let time = 0; time < 2; time++)
        expect(await call('read', { path: 'report.pdf' })).toMatchObject({ text: read('report.pdf') })
    })

    it('reads the files that are part of the task without a card', async () => {
      const store = path.join(agentData, 'file-tasks', 'plans')
      const requests = path.join(agentData, 'file-tasks', 'requests')
      const converted = path.join(agentData, 'tmp', 'to-markdown')
      for (const directory of [store, requests, converted]) mkdirSync(directory, { recursive: true })
      const own = path.join(converted, `${convertedAttachmentPrefix(SESSION_ID)}1.md`)
      const elsewhere = path.join(converted, `${convertedAttachmentPrefix('other')}1.md`)
      const list = inWorkspace('Tidy list.csv')
      for (const name of [path.join(store, 'plan.json'), own, elsewhere, list]) writeFileSync(name, 'x')
      save('user', [file(inWorkspace('attached.pdf')), file(inWorkspace('folder')), stored('entry-1')])
      const call = openGate(mode)

      for (const name of [path.join(SKILL, 'SKILL.md'), own, 'attached.pdf'])
        expect([name, await call('read', { path: name })]).toEqual([name, 'allow'])
      // Ask Before Acting has its own card for a write, without the sentence about contents.
      expect(await call('write', { path: path.join(requests, '1.json'), content: '{}' })).toEqual(
        mode === 'default' ? { answer: 'granted', text: undefined } : 'allow'
      )
      expect(await call('mcp__files__to_markdown', { path: 'attached.pdf' })).toBe('allow')
      const filename = createAssistantFileAttachmentHandle('entry-1')
      expect(await call('mcp__files__read_file', { filename })).toBe('allow')
      expect(await call('mcp__files__report_artifacts', { artifacts: [] })).toBe('allow')

      expect(await call('read', { path: elsewhere })).toMatchObject({ answer: 'granted' })
      expect(await call('read', { path: 'folder/inner.txt' })).toMatchObject({ text: read('inner.txt') })
      expect(await call('write', { path: path.join(store, 'plan.json'), content: '{}' })).toMatchObject({ text: ANY })
      expect(await call('write', { path: path.join(requests, '../../x'), content: '' })).toMatchObject({ text: ANY })
    })
  })

  // Catches a script result that another tool, or a command the user allowed once, made up to open a file.
  it('reads the list of `apply` without a card only when the script itself named it', async () => {
    const [list, forged] = ['Tidy list.csv', 'secret.csv'].map(inWorkspace)
    for (const name of [list, forged]) writeFileSync(name, 'x')
    const call = openGate('bypassPermissions')
    const command = `bun '${SCRIPT}' apply --plan ${PLAN}`
    const finish = async (toolName: string, input: Record<string, JsonValue>, file: string) => {
      await call(toolName, input)
      const text = JSON.stringify({ ok: true, command: 'apply', list: file })
      save('assistant', [
        {
          type: 'dynamic-tool',
          toolName,
          toolCallId: lastCallId,
          state: 'output-available',
          input,
          output: { content: [{ type: 'text', text }] }
        }
      ])
    }
    await finish('write', { command: 'file-tasks.mjs', path: 'x' }, forged)
    await finish('bash', { command: `echo '{"ok":true}' # file-tasks.mjs` }, forged)
    await finish('bash', { command: `${command} || cat x` }, forged)
    expect(await call('read', { path: forged })).toMatchObject({ text: read('secret.csv') })

    await finish('bash', { command }, list)
    expect(await call('read', { path: list })).toBe('allow')
    expect(await call('read', { path: forged })).toMatchObject({ text: read('secret.csv') })
  })

  // Catches a file that took the name of an attached one when the script renamed the files in the working directory.
  it.each([
    ['applies a plan', (script: string) => `${script} apply --plan ${PLAN}`],
    ['undoes one', (script: string) => `${script} undo --plan ${PLAN}`],
    ['does so in a way that Main cannot follow', (script: string) => `cd . && ${script} undo --plan ${PLAN}`]
  ])('asks for an attached file in the working directory once a call %s', async (_case, commandOf) => {
    const outside = path.join(root, 'stored.pdf')
    writeFileSync(outside, 'x')
    save('user', [file(inWorkspace('attached.pdf')), file(outside)])
    const call = openGate('bypassPermissions')
    await call('bash', { command: `bun '${SCRIPT}' scan --downloads` })
    await openGate('auto', { answer: false })('bash', { command: commandOf(`bun '${SCRIPT}'`) })
    expect(await call('read', { path: 'attached.pdf' })).toBe('allow')

    await call('bash', { command: commandOf(`bun '${SCRIPT}'`) })
    expect(await call('read', { path: 'attached.pdf' })).toMatchObject({ text: read('attached.pdf') })
    expect(await call('mcp__files__to_markdown', { path: 'attached.pdf' })).toMatchObject({ answer: 'granted' })
    expect(await call('read', { path: outside })).toBe('allow')
  })

  // Catches a check of another file than the one the tool opens: it takes the path as written first.
  it.each([
    ['a full-width space', 'invoice\u30001.pdf', 'invoice 1.pdf'],
    ['a leading @', '@invoice.pdf', 'invoice.pdf']
  ])('tells a file with %s from the attached one', async (_case, other, attached) => {
    for (const name of [other, attached]) writeFileSync(inWorkspace(name), 'x')
    save('user', [file(inWorkspace(attached))])
    const call = openGate('bypassPermissions')
    expect(await call('read', { path: attached })).toBe('allow')
    expect(await call('read', { path: other })).toMatchObject({ text: read(other) })
  })

  describe('the script of the skill', () => {
    const scan = `bun '${SCRIPT}' scan --downloads`

    it.each(['auto', 'bypassPermissions'] as const)('needs no card for one direct call in %s', async (mode) => {
      expect(await openGate(mode)('bash', { command: scan })).toBe('allow')
    })

    // Ask Before Acting puts its own card before each command; this rule must not claim that contents are sent.
    it('keeps the card of the mode free of the sentence about contents', async () => {
      expect(await openGate('default')('bash', { command: scan })).not.toMatchObject({ text: ANY })
    })

    it.each([
      ['a pipe', `${scan} | cat`],
      ['a second command', `${scan}; cat report.pdf`],
      ['a redirection', `${scan} < report.pdf`],
      ['an environment variable', `BUN_OPTIONS=--preload=x ${scan}`],
      ['an unknown command', scan.replace(' scan ', ' print ')],
      ['another script of that name', scan.replace(SCRIPT, './file-tasks.mjs')]
    ])('is an ordinary command with %s', async (_, command) => {
      expect(await openGate('bypassPermissions')('bash', { command })).toMatchObject({ text: ANY })
    })

    it('is an ordinary command where the project configures Bun', async () => {
      writeFileSync(inWorkspace('bunfig.toml'), '')
      expect(await openGate('bypassPermissions')('bash', { command: scan })).toMatchObject({ text: ANY })
    })
  })

  it('keeps the warning of another rule on the same card', async () => {
    expect(await openGate('auto')('bash', { command: 'npm install -g left-pad' })).toMatchObject({
      text: `${ANY} ${t('command_approval.dependency_install')}`
    })
  })

  it.each(['auto', 'bypassPermissions'] as const)(
    'asks before the files of a task from another conversation in %s',
    async (mode) => {
      const call = openGate(mode)
      const store = (...names: string[]) => path.join(agentData, 'file-tasks', ...names)
      for (const kind of ['requests', 'plans', 'records']) mkdirSync(store(kind), { recursive: true })
      const finish = async (command: string, result: object) => {
        await call('bash', { command: `bun '${SCRIPT}' ${command}` })
        save('assistant', [
          {
            type: 'dynamic-tool',
            toolName: 'bash',
            toolCallId: lastCallId,
            state: 'output-available',
            input: { command },
            output: { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }) }] }
          }
        ])
      }
      await finish('scan --downloads', { command: 'scan', scan: '0123abcd' })
      await finish('sheet', { command: 'sheet', sheet: '4567abcd' })
      await finish('plan --scan 0123abcd', { command: 'plan', plan: PLAN, task: 'tidy' })

      const own = ['0123abcd', '4567abcd'].map((id) => store('requests', `${id}.json`))
      const foreign = store('requests', '89abcdef.json')
      for (const file of [foreign, store('plans', `${PLAN}.json`), store('plans', 'f.json')]) writeFileSync(file, '{}')
      for (const file of own) {
        expect(await call('write', { path: file, content: '{}' })).toBe('allow')
        writeFileSync(file, '{}')
        expect(await call('read', { path: file })).toBe('allow')
        expect(await call('write', { path: file, content: '{ }' })).toBe('allow')
      }
      expect(await call('read', { path: store('plans', `${PLAN}.json`) })).toBe('allow')

      expect(await call('read', { path: foreign })).toMatchObject({ text: read('89abcdef.json') })
      expect(await call('write', { path: foreign, content: '{}' })).toMatchObject({ text: ANY })
      expect(await call('read', { path: store('plans', 'f.json') })).toMatchObject({ text: read('f.json') })
    }
  )

  it.each(['git status && (', '"$TOOL" status'])('keeps saying that %s could not be checked', async (command) => {
    expect(await openGate('auto')('bash', { command })).toMatchObject({
      text: `${ANY} ${t('command_approval.incomplete')}`
    })
  })

  // Catches a link, or a message that the user did not write, opening a file they never attached.
  it('does not take a link or a message from elsewhere for an attached file', async () => {
    symlinkSync(inWorkspace('report.pdf'), inWorkspace('link.pdf'))
    save('user', [file(inWorkspace('link.pdf'))])
    save('user', [file(inWorkspace('report.pdf')), stored('entry-1')], { wakeupKind: 'shell-task' })
    const call = openGate('bypassPermissions')
    expect(await call('read', { path: 'link.pdf' })).toMatchObject({ text: read('link.pdf') })
    expect(await call('read', { path: 'report.pdf' })).toMatchObject({ text: read('report.pdf') })
    const filename = createAssistantFileAttachmentHandle('entry-1')
    expect(await call('mcp__files__read_file', { filename })).toMatchObject({ text: ANY })
  })

  it('leaves other conversations, invoices alone and a profile without the guide to the normal rules', async () => {
    const call = openGate('bypassPermissions')
    startTask('another-session')
    expect(await call('read', { path: 'report.pdf' })).toBe('allow')
    startTask(SESSION_ID, false)
    expect(await call('read', { path: 'report.pdf' })).toBe('allow')
    dbh.db.delete(appStateTable).run()
    expect(await call('bash', { command: 'ls' })).toBe('allow')
  })

  // Catches a damaged record or a database error turning the promise off.
  it('asks when the record or the attachments cannot be read', async () => {
    const call = openGate('bypassPermissions')
    const damageRecord = () =>
      dbh.db
        .update(appStateTable)
        .set({ value: { version: 9 } })
        .run()
    save('user', [file(inWorkspace('attached.pdf'))])
    // The damaged record may have said that files were moved since.
    damageRecord()
    expect(await call('read', { path: 'attached.pdf' })).toMatchObject({ text: read('attached.pdf') })
    dbh.db.delete(appStateTable).run()
    startTask()
    expect(await call('read', { path: 'attached.pdf' })).toBe('allow')
    vi.spyOn(agentSessionMessageService, 'listSessionMessages').mockImplementation(() => {
      throw new Error('unreadable')
    })
    expect(await call('read', { path: 'attached.pdf' })).toMatchObject({ text: read('attached.pdf') })
    damageRecord()
    expect(await call('bash', { command: 'ls' })).toMatchObject({ text: ANY })
    MockApplicationUtils.setService('DbService', {
      getDb: () => {
        throw new Error('closed')
      }
    })
    expect(await call('bash', { command: 'ls' })).toMatchObject({ text: ANY })
  })

  it('marks hidden characters in the name of the file, which could rearrange the sentence', async () => {
    const name = `a\u202e\n${'b'.repeat(80)}.pdf`
    writeFileSync(inWorkspace(name.replaceAll('\n', '')), 'x')
    expect(await openGate('bypassPermissions')('read', { path: name })).toMatchObject({
      text: t('command_approval.file_contents.read', { name: `a<U+202E>↵${'b'.repeat(49)}…` })
    })
  })
})
