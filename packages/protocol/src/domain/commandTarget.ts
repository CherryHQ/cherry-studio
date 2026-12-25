/** Stable identifiers only. Focus, event and view objects stay in the host. */
export interface CommandTarget {
  readonly viewId?: string
  readonly sessionId?: string
  readonly messageId?: string
  readonly workspaceId?: string
  readonly topicId?: string
  readonly agentId?: string
  readonly assistantId?: string
  readonly environmentId?: string | null
  readonly resourceId?: string
}
