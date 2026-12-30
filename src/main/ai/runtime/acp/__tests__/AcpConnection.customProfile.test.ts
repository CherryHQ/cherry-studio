import { appendFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { LocalAgentOverlayService } from '@main/services/localRuntime/LocalAgentOverlayService'
import type * as ShellEnv from '@main/utils/shellEnv'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import type { AgentRuntimeUserInput } from '../../types'
import { AcpConnection } from '../AcpConnection'

const mocks = vi.hoisted(() => ({
  acquireCapability: vi.fn(),
  acquireBrowser: vi.fn(async () => undefined)
}))

vi.mock('../../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
  localBindingMatches: () => true,
  computeLocalAgentProfileSignature: () => '',
  bindLocalContext: (id: string, nativeThreadId: string) => ({
    id,
    runtimeKind: 'local',
    localProviderId: 'local-backend',
    nativeThreadId
  })
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ FileManager: { read: vi.fn(), getPhysicalPath: vi.fn() } })
})

vi.mock('@main/utils/shellEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellEnv>()),
  getRawShellEnv: async () => ({ ...process.env })
}))

vi.mock('../../../mcp/localAgentBrowserBridge', () => ({
  LOCAL_AGENT_AUTOMATION_SERVER_NAME: 'automation',
  acquireLocalAgentBrowserLease: mocks.acquireBrowser
}))

vi.mock('../../../mcp/localAgentCapabilityBridge', () => ({
  acquireLocalAgentCapabilityLeases: mocks.acquireCapability
}))

const FAKE_ACP_SCRIPT = `
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'

const mode = process.argv[2] ?? 'native'
const wirePath = process.argv[3]
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const pendingPermissionResolvers = new Map()
appendFileSync(wirePath, JSON.stringify({ method: 'project-config', params: { disabled: process.env.OPENCODE_DISABLE_PROJECT_CONFIG } }) + '\\n')

function requestToolPermission(reqId, title) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPermissionResolvers.delete(reqId)
      resolve({ timedOut: true, title })
    }, 300)
    pendingPermissionResolvers.set(reqId, (result) => {
      clearTimeout(timer)
      resolve({ timedOut: false, title, result })
    })
    send({
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-native-1',
        toolCall: { toolCallId: 'tc-' + reqId, title, kind: 'other' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' }
        ]
      }
    })
  })
}

rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (!msg.method && msg.id != null && pendingPermissionResolvers.has(msg.id)) {
    const resolve = pendingPermissionResolvers.get(msg.id)
    pendingPermissionResolvers.delete(msg.id)
    resolve(msg.result)
    return
  }
  appendFileSync(wirePath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    appendFileSync(
      wirePath,
      JSON.stringify({
        envSnapshot: {
          OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
          QWEN_HOME: process.env.QWEN_HOME ?? null
        }
      }) + '\\n'
    )
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'FakeACP', version: '1.0.0' },
        agentCapabilities:
          mode === 'native' || mode === 'permission-probe'
            ? { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { systemPrompt: {} } }
            : { loadSession: true, mcpCapabilities: { http: false }, sessionCapabilities: {} }
      }
    })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'acp-native-1' } })
  } else if (msg.method === 'session/load') {
    send({ id: msg.id, result: { sessionId: msg.params.sessionId } })
  } else if (msg.method === 'session/prompt') {
    if (mode === 'permission-probe') {
      const outcomes = []
      outcomes.push(await requestToolPermission(9001, 'cherry_fetch_fetch'))
      outcomes.push(await requestToolPermission(9002, 'mcp_workspace.memory'))
      outcomes.push(await requestToolPermission(9003, 'cherry_skills-read_skill'))
      outcomes.push(await requestToolPermission(9004, 'native_custom_tool'))
      appendFileSync(wirePath, JSON.stringify({ method: 'probe/permission_outcomes', params: { outcomes } }) + '\\n')
    }
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`

function userInput(id: string, text: string): AgentRuntimeUserInput {
  return {
    message: { id, role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
  } as unknown as AgentRuntimeUserInput
}

describe('AcpConnection custom local profile wire payloads', () => {
  let cwd: string
  let scriptPath: string
  let wirePath: string
  const connections: AcpConnection[] = []

  beforeEach(async () => {
    BaseService.resetInstances()
    cwd = await mkdtemp(path.join(tmpdir(), 'acp-custom-profile-'))
    scriptPath = path.join(cwd, 'fake-acp.mjs')
    wirePath = path.join(cwd, 'wire.jsonl')
    await writeFile(scriptPath, FAKE_ACP_SCRIPT, 'utf8')
    appendFileSync(wirePath, '', 'utf8')
    vi.mocked(application.getPath).mockReturnValue(cwd)
  })

  afterEach(async () => {
    await Promise.all(connections.splice(0).map((connection) => connection.close()))
    MockApplicationUtils.resetServices()
    vi.unstubAllEnvs()
    vi.clearAllMocks()
    await rm(cwd, { recursive: true, force: true })
  })

  async function readWire() {
    const raw = await readFile(wirePath, 'utf8')
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            method?: string
            params?: Record<string, unknown>
            envSnapshot?: { OPENCODE_CONFIG_CONTENT: string | null; QWEN_HOME: string | null }
          }
      )
  }

  function makeConnection(mode: 'native' | 'fallback' | 'permission-probe', sessionId: string, presetId = 'devin') {
    const config: LocalAgentConfiguration = {
      presetId,
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath, mode, wirePath],
      env: {}
    }
    const launch = localLaunch(config, `provider-${mode}`)
    const connection = new AcpConnection(sessionId, `agent-${mode}`, launch.config, launch.target, false)
    connections.push(connection)
    return connection
  }

  it.each([
    { system: true, expected: '1' },
    { system: false, expected: undefined }
  ])('limits OpenCode project discovery only in managed workspaces (system=$system)', async ({ system, expected }) => {
    vi.stubEnv('OPENCODE_DISABLE_PROJECT_CONFIG', undefined)
    mocks.acquireCapability.mockResolvedValue({ leases: [], dispose: vi.fn(async () => {}) })
    const workspace = await mkdtemp(path.join(cwd, 'session-'))
    if (!system) vi.mocked(application.getPath).mockReturnValue(path.join(cwd, 'system'))
    const connection = makeConnection('native', 'opencode-session', 'opencode')
    await connection.start(workspace)
    const entry = (await readWire()).find((frame) => frame.method === 'project-config')
    expect(entry).toBeDefined()
    expect(entry?.params?.disabled).toBe(expected)
  })

  it('sends native systemPrompt and HTTP MCP when advertised', async () => {
    const dispose = vi.fn(async () => {})
    mocks.acquireCapability.mockResolvedValue({
      leases: [
        {
          name: 'cherry_skills',
          url: 'http://127.0.0.1:4600/skills',
          token: 'tok-1',
          headers: { authorization: 'Bearer tok-1' },
          dispose
        }
      ],
      dispose
    })

    const connection = makeConnection('native', 's-native')
    await connection.start(cwd, undefined, false, undefined, { systemPrompt: 'Native prompt.' })
    await connection.send(userInput('m1', 'Hello'))
    await connection.close()

    const frames = await readWire()
    const newSession = frames.find((frame) => frame.method === 'session/new')
    const prompt = frames.find((frame) => frame.method === 'session/prompt')
    expect(newSession?.params?.systemPrompt).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'Native prompt.' }]
    })
    expect(newSession?.params?.mcpServers).toEqual([
      {
        type: 'http',
        name: 'cherry_skills',
        url: 'http://127.0.0.1:4600/skills',
        headers: [{ name: 'Authorization', value: 'Bearer tok-1' }]
      }
    ])
    expect(JSON.stringify(prompt?.params?.prompt)).not.toContain('<agent_instructions>')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('falls back to stdio shim MCP and first-turn instructions only when not resuming', async () => {
    const dispose = vi.fn(async () => {})
    mocks.acquireCapability.mockResolvedValue({
      leases: [
        {
          name: 'cherry_skills',
          url: 'http://127.0.0.1:4600/skills',
          token: 'tok-1',
          headers: { authorization: 'Bearer tok-1' },
          dispose
        }
      ],
      dispose
    })

    const fresh = makeConnection('fallback', 's-fallback')
    await fresh.start(cwd, undefined, false, undefined, {
      systemPrompt: 'Fallback prompt.',
      allowSystemPromptFallback: true
    })
    await fresh.send(userInput('m1', 'Turn 1'))
    await fresh.send(userInput('m2', 'Turn 2'))
    await fresh.close()

    const firstFrames = await readWire()
    const newSession = firstFrames.find((frame) => frame.method === 'session/new')
    const freshPrompts = firstFrames.filter((frame) => frame.method === 'session/prompt')
    expect(newSession?.params?.systemPrompt).toBeUndefined()
    expect(newSession?.params?.mcpServers).toEqual([
      expect.objectContaining({
        name: 'cherry_skills',
        env: expect.arrayContaining([
          { name: 'CHERRY_MCP_URL', value: 'http://127.0.0.1:4600/skills' },
          { name: 'CHERRY_MCP_TOKEN', value: 'tok-1' }
        ])
      })
    ])
    expect(freshPrompts).toHaveLength(2)
    expect(JSON.stringify(freshPrompts[0]?.params?.prompt)).toContain(
      '<agent_instructions>\\nFallback prompt.\\n</agent_instructions>'
    )
    expect(JSON.stringify(freshPrompts[1]?.params?.prompt)).not.toContain('<agent_instructions>')

    const resumed = makeConnection('fallback', 's-resume')
    await resumed.start(cwd, 'acp-native-1', false, undefined, {
      systemPrompt: 'Fallback prompt.',
      allowSystemPromptFallback: true
    })
    await resumed.send(userInput('m3', 'Resumed turn'))
    await resumed.close()

    const allFrames = await readWire()
    const loadSession = allFrames.find((frame) => frame.method === 'session/load')
    const allPrompts = allFrames.filter((frame) => frame.method === 'session/prompt')
    expect(loadSession).toBeDefined()
    expect(allPrompts).toHaveLength(3)
    expect(JSON.stringify(allPrompts[2]?.params?.prompt)).not.toContain('<agent_instructions>')
  })

  it('auto-delegates ACP request_permission for underscore, dot, and hyphen leased capability tools to Cherry HTTP MCP policy', async () => {
    const dispose = vi.fn(async () => {})
    mocks.acquireCapability.mockResolvedValue({
      leases: [
        {
          name: 'cherry_fetch',
          url: 'http://127.0.0.1:4600/fetch',
          token: 'tok-fetch',
          headers: { authorization: 'Bearer tok-fetch' },
          dispose
        },
        {
          name: 'workspace',
          url: 'http://127.0.0.1:4600/workspace',
          token: 'tok-ws',
          headers: { authorization: 'Bearer tok-ws' },
          dispose
        },
        {
          name: 'cherry_skills',
          url: 'http://127.0.0.1:4600/skills',
          token: 'tok-skills',
          headers: { authorization: 'Bearer tok-skills' },
          dispose
        }
      ],
      dispose
    })

    const connection = makeConnection('permission-probe', 's-perm-probe')
    await connection.start(cwd, undefined, false, undefined, { systemPrompt: 'Probe.' })
    await connection.send(userInput('m-perm', 'Run probe tools'))
    await connection.close()

    const frames = await readWire()
    const outcomeFrame = frames.find((frame) => frame.method === 'probe/permission_outcomes')
    expect(outcomeFrame?.params?.outcomes).toEqual([
      {
        timedOut: false,
        title: 'cherry_fetch_fetch',
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } }
      },
      {
        timedOut: false,
        title: 'mcp_workspace.memory',
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } }
      },
      {
        timedOut: false,
        title: 'cherry_skills-read_skill',
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } }
      },
      {
        timedOut: true,
        title: 'native_custom_tool'
      }
    ])
  })

  it('delivers config-content and LocalAgentOverlayService home-overlay mounts to ACP child processes and cleans up on close', async () => {
    mocks.acquireCapability.mockResolvedValue({ leases: [], dispose: vi.fn(async () => {}) })
    const overlaysRoot = path.join(cwd, 'launch-overlays')
    vi.mocked(application.getPath).mockImplementation((key) =>
      key === 'feature.agents.launch_overlays' ? overlaysRoot : cwd
    )
    MockApplicationUtils.setService('LocalAgentOverlayService', new LocalAgentOverlayService())

    const oc = makeConnection('native', 's-oc-mount')
    const configContent = JSON.stringify({ skills: { paths: ['/tmp/cherry-mounted-skills'] } })
    await oc.start(cwd, undefined, false, undefined, {
      localSkillMount: {
        mode: 'config-content',
        skillsDir: '/tmp/cherry-mounted-skills',
        envOverrides: { OPENCODE_CONFIG_CONTENT: configContent }
      }
    })
    await oc.close()

    const realQwenHome = path.join(cwd, 'real-qwen')
    const cherrySkillDir = path.join(cwd, 'cherry-skills', 'react-review')
    await mkdir(realQwenHome, { recursive: true })
    await mkdir(cherrySkillDir, { recursive: true })
    await writeFile(path.join(realQwenHome, 'settings.json'), '{"theme":"dark"}', 'utf8')
    await writeFile(path.join(cherrySkillDir, 'SKILL.md'), '# Cherry React Review', 'utf8')

    const qwen = makeConnection('native', 's-qwen-mount')
    await qwen.start(cwd, undefined, false, undefined, {
      localSkillMount: {
        mode: 'home-overlay',
        envVar: 'QWEN_HOME',
        realHome: realQwenHome,
        links: [{ relativePath: path.join('skills', 'react-review'), targetPath: cherrySkillDir, directory: true }]
      }
    })

    const activeSnapshots = (await readWire()).flatMap((frame) => (frame.envSnapshot ? [frame.envSnapshot] : []))
    expect(activeSnapshots).toHaveLength(2)
    expect(activeSnapshots[0]?.OPENCODE_CONFIG_CONTENT).toBe(configContent)
    const liveOverlayHome = activeSnapshots[1]?.QWEN_HOME
    expect(liveOverlayHome).toBeTruthy()
    expect(await readFile(path.join(liveOverlayHome!, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
    expect(await readFile(path.join(liveOverlayHome!, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )

    await qwen.close()
    await expect(stat(liveOverlayHome!)).rejects.toThrow()
    expect(oc.localRuntime.env).toEqual({})
    expect(qwen.localRuntime.env).toEqual({})
  })
})
