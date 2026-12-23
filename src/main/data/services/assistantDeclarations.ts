import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import * as z from 'zod'

import { genUiInputSchema, repairGenUiInput } from '@cherrystudio/gen-ui-protocol'
import {
  agentSessionMessageTable as messages,
  agentSessionMessagePartTable as parts
} from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { canonicalizeCherryMcpToolName } from '@shared/ai/tools/cherryToolIdentity'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { AssistantEntry } from '@shared/data/api/schemas/personalAssistant'
import type { CherryMessagePart } from '@shared/data/types/message'
import { isKnownNavigationPath } from '@shared/utils/navigationPath'

import { hydrateAgentSessionMessagePartRefsTx } from './agentSessionMessageTree'

const declaration = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  kind: z.enum(['answer', 'progress', 'notice']),
  workRef: z.string().min(1).optional(),
  revision: z.number().int().positive().optional(),
  members: z.array(z.string()).optional(),
  files: z.array(z.object({ fileEntryId: z.string().min(1), deliveryId: z.string().optional() })).optional(),
  createdAt: z.number().optional()
})
export type AssistantDeclaration = z.infer<typeof declaration>

// Pi exposes raw MCP blocks in hooks and a decoded result on persisted message parts.
export function readDeclaration(output: unknown): AssistantDeclaration | undefined {
  if (output && typeof output === 'object' && 'details' in output) {
    const details = output.details
    if (details && typeof details === 'object') {
      if ('structuredContent' in details) output = details.structuredContent
      else if ('pa' in details) output = details
    }
  }
  const blocks = Array.isArray(output)
    ? output
    : output && typeof output === 'object' && 'content' in output
      ? output.content
      : undefined
  if (Array.isArray(blocks)) {
    const first = blocks[0]
    if (first?.type !== 'text') return
    output = first.text
  }
  if (typeof output === 'string') {
    try {
      output = JSON.parse(output)
    } catch {
      return
    }
  }
  if (!output || typeof output !== 'object' || !('pa' in output)) return
  const parsed = declaration.safeParse(output.pa)
  return parsed.success ? parsed.data : undefined
}

// Query the exact wire names already persisted by Pi, including pre-Extensions replies.
const previousTools = [
  'mcp__cherry_tools__send_to_user',
  'mcp__cherry_tools__report_artifacts',
  'mcp__cherry_tools__render_ui',
  'mcp__assistant__navigate'
]
const currentTools = previousTools.map(canonicalizeCherryMcpToolName)
const [textTool, fileTool, panelTool, navigationTool] = currentTools
export const assistantDeclarationTools = [...previousTools, ...currentTools.map((name) => name.replaceAll('-', '_'))]
const navigation = z.object({ path: z.string(), query: z.record(z.string(), z.string()).optional() })

type Presented = AssistantDeclaration &
  Pick<AssistantEntry, 'text' | 'genUi' | 'navigation' | 'workspaceId'> & {
    createdAt: number
    reply?: Pick<AssistantEntry, 'messageSnapshot' | 'modelId'>
  }

function content(part: CherryMessagePart) {
  if (part.type !== 'dynamic-tool' || part.state !== 'output-available' || part.preliminary) return
  const result = readDeclaration(part.output)
  if (!result || !part.input || typeof part.input !== 'object') return
  const args = part.input as Record<string, unknown>
  switch (canonicalizeCherryMcpToolName(part.toolName)) {
    case textTool:
      if (typeof args.message === 'string') return { ...result, text: args.message.trim() }
      return
    case fileTool:
      if (result.files?.length) return { ...result, text: typeof args.summary === 'string' ? args.summary.trim() : '' }
      return
    case panelTool: {
      const input = genUiInputSchema.safeParse(
        repairGenUiInput({ elements: args.elements }) ?? { elements: args.elements }
      )
      if (input.success) return { ...result, text: '', genUi: input.data }
      return
    }
    case navigationTool: {
      const route = navigation.safeParse(args)
      if (!route.success) return
      const path = route.data.path.startsWith('/') ? route.data.path : '/' + route.data.path
      if (isKnownNavigationPath(path)) return { ...result, text: '', navigation: { ...route.data, path } }
    }
  }
  return undefined
}

/** Restrict by owning input when checking one receipt; projections never read arbitrary tool payloads. */
export function declarationsTx(tx: DbOrTx, sessionId: string, sources?: readonly string[]): Presented[] {
  const eligible = tx
    .select({ id: messages.replyId })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        sources ? inArray(messages.id, [...sources]) : undefined,
        isNotNull(messages.replyId)
      )
    )
  const rows = tx
    .select({
      partId: parts.id,
      payload: parts.payload,
      reply: parts.messageId,
      createdAt: parts.createdAt,
      messageSnapshot: messages.messageSnapshot,
      modelId: messages.modelId
    })
    .from(parts)
    .innerJoin(messages, and(eq(messages.sessionId, parts.sessionId), eq(messages.id, parts.messageId)))
    .where(
      and(
        eq(parts.sessionId, sessionId),
        eq(messages.role, 'assistant'),
        eq(parts.type, 'dynamic-tool'),
        inArray(sql`json_extract(${parts.payload}, '$.toolName')`, assistantDeclarationTools),
        sources ? inArray(parts.messageId, eligible) : undefined
      )
    )
    .orderBy(messages.createdAt, messages.id, parts.seq)
    .all()
  const seen = new Set<string>()
  const entries: Presented[] = []
  const owners = new Map(
    tx
      .select({ id: messages.id, reply: messages.replyId })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'user'),
          sources ? inArray(messages.id, [...sources]) : undefined
        )
      )
      .all()
      .map((row) => [row.id, row.reply])
  )
  let previousReply: string | undefined
  let displayedAt = 0
  for (const row of rows) {
    let part = row.payload
    if (part.type === 'dynamic-tool' && part.state === 'output-available' && isDeferredToolOutput(part.output)) {
      const ref = part.output.$deferredToolResult
      if ((ref.partId && ref.partId !== row.partId) || ref.toolCallId !== part.toolCallId) continue
      part = hydrateAgentSessionMessagePartRefsTx(tx, row.reply, [part], [row.partId], () => true)[0]
    }
    const item = content(part)
    if (!item || seen.has(item.id) || owners.get(item.sourceId) !== row.reply) continue
    seen.add(item.id)
    // The timeline merges replies and reminders by time. Concurrent calls within a reply keep Pi's part order.
    const completedAt = item.createdAt ?? row.createdAt
    displayedAt = previousReply === row.reply ? Math.max(displayedAt, completedAt) : completedAt
    previousReply = row.reply
    entries.push({
      ...item,
      createdAt: displayedAt,
      reply: {
        ...(row.messageSnapshot && { messageSnapshot: row.messageSnapshot }),
        ...(row.modelId && { modelId: row.modelId })
      }
    })
  }
  const historical = tx
    .select({ id: messages.id, data: messages.data })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        sources ? inArray(messages.id, [...sources]) : undefined,
        sql`json_type(${messages.data},'$.paHistorical')='array'`
      )
    )
    .all()
  for (const row of historical) {
    for (const old of row.data.paHistorical ?? []) {
      entries.push({
        id: old.id,
        createdAt: old.createdAt,
        kind: old.kind,
        sourceId: row.id,
        text: old.text,
        workRef: old.workRef ?? undefined,
        revision: old.revision ?? undefined,
        workspaceId: old.workspaceId ?? undefined,
        files: old.files.map((fileEntryId) => ({ fileEntryId })),
        members: old.intent.startsWith('joint:') ? old.intent.slice(6).split(',') : undefined
      })
    }
  }
  return entries
}
