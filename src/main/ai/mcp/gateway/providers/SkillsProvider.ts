import type { CallToolResult } from '@modelcontextprotocol/server'

import {
  type AttachedLocalSkillDescriptor,
  createLocalAgentSkillsServer
} from '@main/ai/mcp/servers/localAgentSkillsServer'
import { isAgentMcpToolDisabled, buildRawMcpToolName } from '@shared/ai/tools/cherryToolIdentity'

import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayInstructionSection,
  GatewayToolDescriptor,
  SessionMcpCapabilityProvider
} from '../types'
import { callInProcessTool, connectInProcessMcpServer, listInProcessTools } from './inProcessMcpProvider'

const SKILLS_READ_ONLY_TOOLS = new Set(['list_skills', 'read_skill', 'read_skill_file'])

export interface SkillsProviderInput {
  readonly getSkills: () => readonly AttachedLocalSkillDescriptor[]
  readonly includeSkillBridge: boolean
}

/** Exposes attached Cherry Studio skills (`skills__list_skills`, `read_skill`, `read_skill_file`) via the gateway. */
export class SkillsProvider implements SessionMcpCapabilityProvider {
  readonly id = 'skills'
  private connection?: Awaited<ReturnType<typeof connectInProcessMcpServer>>
  private mountedKey?: string
  private connectInFlight?: Promise<void>
  private disposed = false

  constructor(private readonly input: SkillsProviderInput) {}

  hasPotentialTools(): boolean {
    return this.input.includeSkillBridge && this.input.getSkills().length > 0
  }

  private ensureConnected(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const skills = this.input.getSkills()
    const key = skills
      .map((s) => `${s.id}:${s.directory}`)
      .sort()
      .join('|')
    if (this.connection && this.mountedKey === key && !this.connectInFlight) return Promise.resolve()

    const previousTask = this.connectInFlight ?? Promise.resolve()
    const task = previousTask
      .catch(() => {})
      .then(async () => {
        if (this.disposed) return
        const latestSkills = this.input.getSkills()
        const latestKey = latestSkills
          .map((s) => `${s.id}:${s.directory}`)
          .sort()
          .join('|')
        if (this.connection && this.mountedKey === latestKey) return

        const previous = this.connection
        if (!this.input.includeSkillBridge || latestSkills.length === 0) {
          this.connection = undefined
          this.mountedKey = undefined
          if (previous) await previous.dispose()
          return
        }

        const connection = await connectInProcessMcpServer('skills', () => createLocalAgentSkillsServer(latestSkills))
        if (this.disposed) {
          await connection.dispose()
          return
        }
        this.connection = connection
        this.mountedKey = latestKey
        if (previous) await previous.dispose().catch(() => {})
      })
    this.connectInFlight = task
    void task.finally(() => {
      if (this.connectInFlight === task) this.connectInFlight = undefined
    })
    return task
  }

  async listTools(ctx: GatewayEvalContext): Promise<readonly GatewayToolDescriptor[]> {
    if (!this.hasPotentialTools()) return []
    await this.ensureConnected()
    if (!this.connection || this.disposed) return []
    const tools = await listInProcessTools(this.connection.client)
    return tools
      .filter((tool) => !isAgentMcpToolDisabled(buildRawMcpToolName('skills', tool.name), ctx.disabledTools))
      .map((tool) => ({
        canonicalKey: `skills/${tool.name}`,
        wirePrefix: 'skills',
        rawToolName: tool.name,
        serverDisplayName: 'skills',
        displayName: tool.title ?? tool.name,
        target: { kind: 'skills' as const },
        tool: {
          ...tool,
          annotations: { ...tool.annotations, readOnlyHint: SKILLS_READ_ONLY_TOOLS.has(tool.name) }
        },
        providerId: this.id
      }))
  }

  getInstructions(): readonly GatewayInstructionSection[] | undefined {
    if (!this.hasPotentialTools()) return undefined
    const skills = this.input.getSkills()
    if (skills.length === 0) return undefined
    return [
      {
        label: 'skills',
        text: `Attached Cherry Studio skills (${skills.map((s) => s.folderName).join(', ')}). Use skills__list_skills, skills__read_skill, and skills__read_skill_file to inspect them on demand.`
      }
    ]
  }

  async callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult> {
    if (this.connectInFlight) await this.connectInFlight.catch(() => {})
    if (!this.connection) {
      return { isError: true, content: [{ type: 'text', text: 'Skills bridge is unavailable' }] }
    }
    return callInProcessTool(this.connection.client, descriptor.rawToolName, args, ctx.signal, {
      onProgress: ctx.onProgress
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const connection = this.connection
    this.connection = undefined
    await connection?.dispose()
  }
}
