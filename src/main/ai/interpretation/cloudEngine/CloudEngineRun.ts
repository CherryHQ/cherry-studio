import type { InterpretationDirection } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import type { InterpretationEngineRequest, InterpretationEngineRun } from '../engineTypes'
import type { CloudService } from './cloudLink'
import { CloudStretch } from './CloudStretch'

/** How long a service may take to complete what was said before a pause or a change of direction. */
const FINISH_LIMIT_MS = 10_000
/** The session service stops waiting after five seconds and then ignores what the engine reports. */
const STOP_LIMIT_MS = 4_500

/**
 * One session with a cloud service. Nothing here knows which service it is.
 * Connections close during a pause, and a change of direction opens new ones, so each stretch has its own.
 */
export class CloudEngineRun implements InterpretationEngineRun {
  private directions: readonly InterpretationDirection[]
  /** Absent while paused. */
  private current?: CloudStretch
  private readonly finishing = new Set<CloudStretch>()
  private stretches = 0
  private connected = true

  constructor(
    private readonly request: InterpretationEngineRequest,
    private readonly service: CloudService
  ) {
    this.directions = request.directions
  }

  /** Rejects when the service cannot be used. */
  start(): Promise<void> {
    this.current = this.newStretch()
    return this.current.start()
  }

  write(chunk: SpeechPcmChunk): void {
    this.current?.write(chunk)
  }

  /** Captions that are still on their way arrive later. Waiting for them here would delay a stop. */
  async pause(): Promise<void> {
    this.finishCurrent()
  }

  async resume(): Promise<void> {
    this.current ??= this.newStretch(true)
  }

  async setDirections(directions: readonly InterpretationDirection[]): Promise<void> {
    this.directions = directions
    if (!this.current) return
    this.finishCurrent()
    this.current = this.newStretch(true)
  }

  async stop(): Promise<void> {
    this.finishCurrent()
    await Promise.all([...this.finishing].map((stretch) => stretch.finish(STOP_LIMIT_MS)))
  }

  private finishCurrent(): void {
    const stretch = this.current
    if (!stretch) return
    this.current = undefined
    this.finishing.add(stretch)
    void stretch.finish(FINISH_LIMIT_MS).then(() => this.finishing.delete(stretch))
  }

  private newStretch(connectNow = false): CloudStretch {
    const { emit, signal } = this.request
    const stretch: CloudStretch = new CloudStretch({
      name: `${++this.stretches}`,
      directions: this.directions,
      service: this.service,
      emit,
      onConnected: (connected) => {
        if (this.current !== stretch || this.connected === connected) return
        this.connected = connected
        emit({ type: 'connection', connected })
      },
      onFailed: (reason) => emit({ type: 'failed', reason }),
      signal
    })
    if (connectNow) stretch.startUnnoticed()
    return stretch
  }
}
