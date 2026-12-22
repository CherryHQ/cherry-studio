type Tick = (now: number) => void

/** One demand-driven clock per renderer, including parallel answers and wait indicators. */
class StreamFrameService {
  private pending = new Set<Tick>()
  private frame?: number

  request(tick: Tick) {
    this.pending.add(tick)
    this.frame ??= requestAnimationFrame(this.run)
  }

  cancel(tick: Tick) {
    this.pending.delete(tick)
    if (!this.pending.size && this.frame !== undefined) {
      cancelAnimationFrame(this.frame)
      this.frame = undefined
    }
  }

  private run = () => {
    this.frame = undefined
    const batch = [...this.pending]
    const now = performance.now()
    for (const tick of batch) {
      if (this.pending.delete(tick)) tick(now)
    }
  }
}

export const streamFrameService = new StreamFrameService()
