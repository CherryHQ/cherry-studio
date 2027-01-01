import { InferenceMetricsClient, type NativeMetricsSnapshot } from './InferenceMetricsClient'

/**
 * Coordinates on-demand native hardware & per-PID inference metric sampling.
 * Falls back cleanly to `undefined` when the native helper is unavailable on the host.
 */
class InferenceMetricsService {
  private readonly client = new InferenceMetricsClient()

  sample(pids: readonly number[]): Promise<NativeMetricsSnapshot | undefined> {
    return this.client.sample(pids)
  }

  stop(): void {
    this.client.stop()
  }
}

export const inferenceMetricsService = new InferenceMetricsService()
