export interface WorkContinuationSearch {
  continueWorkRef: string
  workWorkspaceId: string
  expectedRevision: number
}

interface WorkReferenceSearch extends Partial<WorkContinuationSearch> {
  workRef?: string
  invalidWorkReference?: true
}

export function readProjectLocator(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= 256 ? value : undefined
}

export function readWorkContinuation(search: Record<string, unknown>): WorkContinuationSearch | undefined {
  const continueWorkRef = readProjectLocator(search.continueWorkRef)
  const workWorkspaceId = readProjectLocator(search.workWorkspaceId)
  const rawRevision = search.expectedRevision
  const expectedRevision =
    typeof rawRevision === 'number'
      ? rawRevision
      : typeof rawRevision === 'string' && /^[1-9]\d*$/.test(rawRevision)
        ? Number(rawRevision)
        : 0
  if (!continueWorkRef || !workWorkspaceId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
    return undefined
  return { continueWorkRef, workWorkspaceId, expectedRevision }
}

export function readWorkReferenceSearch(search: Record<string, unknown>): WorkReferenceSearch {
  const hasPreview = search.workRef !== undefined
  const hasContinuation =
    search.continueWorkRef !== undefined ||
    search.workWorkspaceId !== undefined ||
    search.expectedRevision !== undefined
  if (search.invalidWorkReference === true || (hasPreview && hasContinuation)) return { invalidWorkReference: true }
  if (hasPreview) {
    const workRef = readProjectLocator(search.workRef)
    return workRef ? { workRef } : { invalidWorkReference: true }
  }
  return hasContinuation ? (readWorkContinuation(search) ?? { invalidWorkReference: true }) : {}
}
