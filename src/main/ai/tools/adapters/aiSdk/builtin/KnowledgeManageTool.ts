/**
 * Knowledge base write tool — the destructive companion to the read tools.
 *
 * One tool with an `action`: add source(s) to a base (a single source, or a batch via `items`),
 * delete / re-index existing documents addressed by their Concept ID, or create a new
 * (BM25-only) knowledge base by name. The effective knowledge
 * base scope (the assistant's static binding narrowed by the composer's per-turn
 * selection, or that selection alone when there is no binding — see
 * `resolveKnowledgeBaseScope`) flows in via
 * `RequestContext.knowledgeBaseIds` and scopes which bases are reachable.
 * The plugin supplies the approval default. A newly created base still needs
 * to be selected or bound before ordinary chat can use it.
 */

import { type InferToolInput, type InferToolOutput, tool } from 'ai'
import * as z from 'zod'

import { hasHumanApproval } from '@main/ai/toolApproval/chatGate'
import { KB_MANAGE_TOOL_NAME, kbManageInputSchema, kbManageOutputSchema } from '@shared/ai/builtinTools'

import {
  KNOWLEDGE_MANAGE_TITLE,
  KNOWLEDGE_MANAGE_DESCRIPTION,
  knowledgeLookupErrorSchema,
  knowledgeManageModelOutput,
  manageKnowledge
} from '../../../knowledgeLookup'
import { getToolCallContext } from '../context'
import type { ToolEntry } from '../types'

export { KB_MANAGE_TOOL_NAME }

// Mirror the read tools: an out-of-scope base / missing field / service error returns `{ error }`, so the output is a union.
const knowledgeManageResultSchema = z.union([kbManageOutputSchema, knowledgeLookupErrorSchema])

const kbManageTool = tool({
  title: KNOWLEDGE_MANAGE_TITLE,
  description: KNOWLEDGE_MANAGE_DESCRIPTION,
  inputSchema: kbManageInputSchema,
  outputSchema: knowledgeManageResultSchema,
  execute: async (input, options) => {
    const { request, toolCallId } = getToolCallContext(options)
    // Synthesis provenance distinguishes approval flavors: the chatGate wrapper records a
    // consumed user approval for this call id before execute runs; an automatic execution never
    // records one, so its synthesis omits the §5.2 human verification record.
    return manageKnowledge(input, request.knowledgeBaseIds ?? [], {
      humanApproved: hasHumanApproval(request, toolCallId)
    })
  },
  toModelOutput: ({ output }) => knowledgeManageModelOutput(output)
})

export function createKbManageToolEntry(): ToolEntry {
  return {
    name: KB_MANAGE_TOOL_NAME,
    namespace: 'kb',
    description: 'Add, delete, or re-index documents in a knowledge base, or create a new one',
    defer: 'never',
    tool: kbManageTool,
    applies: (scope) => scope.hasAnyKnowledgeBase === true && (scope.knowledgeBaseIds?.length ?? 0) > 0
  }
}

export type KnowledgeManageToolInput = InferToolInput<typeof kbManageTool>
export type KnowledgeManageToolOutput = InferToolOutput<typeof kbManageTool>
