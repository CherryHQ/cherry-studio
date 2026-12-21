import * as z from 'zod'

import { ToolAskUserQuestionItemSchema } from '@cherrystudio/agent-runtime/tools'

export const PersonalAssistantQuestionPreviewSchema = z.strictObject({
  kind: z.literal('question'),
  questions: z.array(ToolAskUserQuestionItemSchema).min(1)
})

// The original call owns the questions. Only the user's answers and notes cross back to the worker.
export const AskUserQuestionResponseSchema = z.object({
  answers: z.record(z.string(), z.string()),
  annotations: z.record(z.string(), z.object({ notes: z.string().optional() })).optional()
})
export type AskUserQuestionResponse = z.infer<typeof AskUserQuestionResponseSchema>

export const NativeInteractionInputSchema = z.object({ responseMode: z.literal('native-request') })

export const InterviewActionSchema = z.enum(['discuss', 'skip-interview'])
export type InterviewAction = z.infer<typeof InterviewActionSchema>

export const NativeQuestionReplySchema = z.union([
  z.object({
    action: InterviewActionSchema,
    selections: z.array(z.object({ selected: z.array(z.string()), freeform: z.literal(true).optional() }))
  }),
  z.object({
    action: z.literal('submit').default('submit'),
    selections: z.array(z.object({ selected: z.array(z.string()), notes: z.string().optional() }))
  })
])
export type NativeQuestionReply = z.infer<typeof NativeQuestionReplySchema>
