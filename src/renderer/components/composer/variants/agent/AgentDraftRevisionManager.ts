class AgentDraftRevisionManager {
  private readonly revisions = new Map<string, { number: number; receipt?: Promise<boolean> }>()

  current(cacheKey: string): number {
    return this.revisions.get(cacheKey)?.number ?? 0
  }

  pending(cacheKey: string) {
    return this.revisions.get(cacheKey)?.receipt
  }

  async track(cacheKey: string, expected: number, receipt: Promise<boolean>) {
    const draft = this.revisions.get(cacheKey)
    if (!draft || draft.number !== expected) return receipt
    draft.receipt = receipt
    try {
      return await receipt
    } finally {
      delete draft.receipt
    }
  }

  advance(cacheKey: string): number {
    const revision = this.current(cacheKey) + 1
    this.revisions.set(cacheKey, { number: revision })
    return revision
  }
}

export const agentDraftRevisionManager = new AgentDraftRevisionManager()
