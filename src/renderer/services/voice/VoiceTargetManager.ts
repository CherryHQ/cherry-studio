export interface VoiceReplaceRange {
  readonly from: number
  readonly to: number
}

export interface VoiceTranscriptPreview {
  readonly text: string
  readonly provisionalStart: number
}

export interface VoiceTargetRegistration {
  readonly targetId: string
  readonly owner: Window
  readonly sourceEntityId: string
  readonly captureReplaceRange: () => VoiceReplaceRange | null
  readonly replaceRange: (range: VoiceReplaceRange, text: string) => boolean
  /** Displays an unfinished transcript in place without committing it; `null` clears it. */
  readonly setPreview?: (preview: VoiceTranscriptPreview | null) => boolean
  /** Lets a finished dictation be sent from here; without it, dictation only fills in text. */
  readonly submission?: VoiceTargetSubmission
}

export interface VoiceTargetSubmission {
  /** Changes with every edit, also one that is undone; `null` while the draft must not be sent by itself. */
  readonly captureDraft: () => string | null
  /** Sends the draft the way the send button does. */
  readonly submit: () => void
}

export interface CapturedVoiceTarget {
  readonly targetId: string
  readonly owner: Window
  readonly sourceEntityId: string
  readonly bindingToken: symbol
}

export type VoiceTargetInsertResult = 'inserted' | 'unavailable'
export type VoiceTargetPreviewResult = 'shown' | 'unavailable'

interface RegisteredVoiceTarget extends VoiceTargetRegistration {
  readonly bindingToken: symbol
}

function clearPreview(target: RegisteredVoiceTarget | undefined): void {
  try {
    target?.setPreview?.(null)
  } catch {
    // The surface may already be torn down; it has nothing left to display.
  }
}

function captureRange(target: RegisteredVoiceTarget): VoiceReplaceRange | null {
  const range = target.captureReplaceRange()
  if (
    !range ||
    !Number.isInteger(range.from) ||
    !Number.isInteger(range.to) ||
    range.from < 0 ||
    range.to < range.from
  ) {
    return null
  }
  return Object.freeze({ from: range.from, to: range.to })
}

export class VoiceTargetManager {
  private readonly targets = new Map<string, RegisteredVoiceTarget>()
  private current?: RegisteredVoiceTarget
  private snapshot: CapturedVoiceTarget | null = null
  private readonly listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): CapturedVoiceTarget | null => this.snapshot

  bind(registration: VoiceTargetRegistration): () => void {
    const previous = this.targets.get(registration.targetId)
    if (this.current === previous) this.current = undefined
    // A preview belongs to the binding that showed it; the final text can no longer land there.
    clearPreview(previous)

    const target: RegisteredVoiceTarget = { ...registration, bindingToken: Symbol(registration.targetId) }
    this.targets.set(target.targetId, target)
    this.publish()

    return () => {
      if (this.targets.get(target.targetId) !== target) return
      this.remove(target)
    }
  }

  markCurrent(targetId: string): boolean {
    const target = this.targets.get(targetId)
    if (!target || target.owner.closed) {
      if (this.current?.targetId === targetId) this.current = undefined
      this.publish()
      return false
    }
    this.current = target
    this.publish()
    return true
  }

  captureCurrent(): CapturedVoiceTarget | null {
    const target = this.current
    if (!target || this.targets.get(target.targetId) !== target || target.owner.closed) return null
    if (!captureRange(target)) return null
    return Object.freeze({
      targetId: target.targetId,
      owner: target.owner,
      sourceEntityId: target.sourceEntityId,
      bindingToken: target.bindingToken
    })
  }

  insert(binding: CapturedVoiceTarget, text: string): VoiceTargetInsertResult {
    const target = this.resolve(binding)
    if (!target) return 'unavailable'
    const liveRange = captureRange(target)
    return liveRange && target.replaceRange(liveRange, text) ? 'inserted' : 'unavailable'
  }

  preview(binding: CapturedVoiceTarget, preview: VoiceTranscriptPreview | null): VoiceTargetPreviewResult {
    const target = this.resolve(binding)
    if (!target?.setPreview) return 'unavailable'
    try {
      return target.setPreview(preview) ? 'shown' : 'unavailable'
    } catch {
      return 'unavailable'
    }
  }

  captureDraft(binding: CapturedVoiceTarget): string | null {
    return this.resolve(binding)?.submission?.captureDraft() ?? null
  }

  submit(binding: CapturedVoiceTarget): void {
    this.resolve(binding)?.submission?.submit()
  }

  insertIntoCurrent(text: string, intent: 'user_recovery'): VoiceTargetInsertResult {
    if (intent !== 'user_recovery') return 'unavailable'
    const binding = this.captureCurrent()
    return binding ? this.insert(binding, text) : 'unavailable'
  }

  private resolve(binding: CapturedVoiceTarget): RegisteredVoiceTarget | undefined {
    const target = this.targets.get(binding.targetId)
    return target &&
      target.bindingToken === binding.bindingToken &&
      target.owner === binding.owner &&
      target.sourceEntityId === binding.sourceEntityId &&
      !target.owner.closed
      ? target
      : undefined
  }

  private remove(target: RegisteredVoiceTarget): void {
    clearPreview(target)
    this.targets.delete(target.targetId)
    if (this.current === target) this.current = undefined
    this.publish()
  }

  private publish(): void {
    const target = this.current
    if (this.snapshot?.bindingToken === target?.bindingToken) return
    this.snapshot = target
      ? Object.freeze({
          targetId: target.targetId,
          owner: target.owner,
          sourceEntityId: target.sourceEntityId,
          bindingToken: target.bindingToken
        })
      : null
    this.listeners.forEach((listener) => listener())
  }
}

export const voiceTargetManager = new VoiceTargetManager()
