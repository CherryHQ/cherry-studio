/**
 * Chat write-side context.
 *
 * Owned by `ChatContent`, which composes `useChat` + DataApi mutations into a
 * single bag of operations and passes it down the tree. Per-message consumers
 * use `useMessage(messageId, topic)`; topic-level and dynamic-id consumers use
 * `useChatWrite()`.
 */

import { createContext, use } from 'react'

import type { AssistantTurnOptions, CherryMessagePart } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'
import type { TranslationPartData } from '@shared/data/types/uiParts'

/** Optional arguments passed alongside `deleteMessage`. */
export interface DeleteMessageOptions {
  modelName?: string
  /** Complete multi-select plan, used to reject unsafe batches before their first write. */
  selectedMessageIds?: readonly string[]
}

export type MessageDeleteAvailability = { enabled: true } | { enabled: false; reason: 'not-loaded' | 'generating' }

/** Chat write actions injected via React Context. Operations delegate to DataApi + useChat. */
/** Options carried alongside a regenerate request. */
export interface RegenerateOptions {
  /**
   * Override the assistant model for this turn. Used by "mention model"
   * (`@`) on an assistant message — the regenerated response joins the
   * existing sibling group as a new member using the chosen model, so the
   * group becomes a side-by-side comparison of different models.
   */
  modelId?: UniqueModelId
  /** Explicit request controls; when omitted, uses current composer controls, falling back to the source assistant turn. */
  turnOptions?: AssistantTurnOptions
}

export interface ChatWriteActions {
  /** Whether a context boundary can be created or removed in the current topic state. */
  canStartNewContext: boolean
  /** Create a context boundary at the active leaf, or remove it when it is already the active leaf. */
  startNewContext: () => Promise<void>
  regenerate: (messageId?: string, options?: RegenerateOptions) => Promise<void>
  resend: (messageId?: string) => Promise<void>
  /** Model ids of the direct replies of `userMessageId`, from the live message list. */
  getDirectAssistantModelIds?: (userMessageId: string) => UniqueModelId[]
  getMessageDeleteAvailability: (id: string) => MessageDeleteAvailability
  deleteMessage: (id: string, options?: DeleteMessageOptions) => Promise<void>
  deleteMessageGroup: (messageIds: readonly string[]) => Promise<void>
  pause: () => void
  editMessage: (
    messageId: string,
    edit: CherryMessagePart[] | { translation: TranslationPartData | null }
  ) => Promise<void>
  /**
   * Branch a user message: create a sibling with edited parts, make it active,
   * then regenerate the assistant response anchored at that sibling. The source
   * message stays intact, including for the first root user message.
   */
  forkAndResend: (
    messageId: string,
    editedParts: CherryMessagePart[],
    turnOptions?: AssistantTurnOptions
  ) => Promise<void>
  /**
   * Pin `messageId` as the topic's active node. The scroll view truncates
   * there; the user's next message becomes the new leaf and the tree forks.
   */
  setActiveNode: (messageId: string) => Promise<void>
  /**
   * Switch to the branch passing through `throughNodeId`. Resolves the
   * branch's leaf (most recent live descendant of `throughNodeId`, or
   * the node itself if it has no live children) and pins it as the
   * topic's active node — so the conversation view shows the full
   * follow-up chain rather than truncating mid-branch.
   *
   * Used by sibling navigation (per-message `< i/N >`) and multi-model
   * tab switches.
   */
  setActiveBranch: (throughNodeId: string) => Promise<void>
  refresh: () => Promise<unknown>
}

export const ChatWriteContext = createContext<ChatWriteActions | null>(null)

export const ChatWriteProvider = ChatWriteContext.Provider

/**
 * Zero-arg accessor. Returns `null` outside a `ChatWriteProvider` —
 * callers that must have a value should throw or early-return.
 */
export function useChatWrite(): ChatWriteActions | null {
  return use(ChatWriteContext)
}
