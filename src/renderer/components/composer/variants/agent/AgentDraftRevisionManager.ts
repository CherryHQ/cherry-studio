class AgentDraftRevisionManager {
  private readonly revisions = new Map<string, number>()

  current(cacheKey: string): number {
    return this.revisions.get(cacheKey) ?? 0
  }

  advance(cacheKey: string): number {
    const revision = this.current(cacheKey) + 1
    this.revisions.set(cacheKey, revision)
    return revision
  }
}

export const agentDraftRevisionManager = new AgentDraftRevisionManager()
