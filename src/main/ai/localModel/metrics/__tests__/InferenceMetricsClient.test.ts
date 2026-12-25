import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { InferenceMetricsClient } from '../InferenceMetricsClient'

function createMockHelperScript(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inference-metrics-test-'))
  const file = path.join(dir, 'helper.cjs')
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  return file
}

describe('InferenceMetricsClient', () => {
  let client: InferenceMetricsClient | undefined

  afterEach(() => {
    client?.stop()
    client = undefined
  })

  it('returns undefined when no native helper binary is available', async () => {
    client = new InferenceMetricsClient(() => undefined)
    expect(await client.sample([process.pid])).toBeUndefined()
  })

  it('computes per-PID CPU and GPU deltas across consecutive NDJSON samples and preserves host temperatures', async () => {
    const script = createMockHelperScript(`
      const rl = require('node:readline').createInterface({ input: process.stdin });
      let tick = 0;
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        if (req.op === 'quit') process.exit(0);
        tick += 1;
        const pid = String(req.pids[0]);
        const response = tick === 1
          ? {
              timestampMs: 1000,
              cpuTemp: 72.5,
              gpuTemp: 64.0,
              gpu: 40,
              gpuBytes: 1024,
              processes: { [pid]: { memoryBytes: 512000, cpuNs: 100_000_000, gpuNs: 100_000_000 } }
            }
          : {
              timestampMs: 2000,
              cpuTemp: 74.0,
              gpuTemp: 66.0,
              gpu: 55,
              gpuBytes: 2048,
              processes: { [pid]: { memoryBytes: 768000, cpuNs: 500_000_000, gpuNs: 450_000_000 } }
            };
        process.stdout.write(JSON.stringify(response) + '\\n');
      });
    `)
    client = new InferenceMetricsClient(() => script)

    const first = await client.sample([4242])
    expect(first).toEqual({
      cpuTemp: 72.5,
      gpuTemp: 64,
      gpu: 40,
      gpuBytes: 1024,
      modelMetrics: { memoryBytes: 512000 }
    })

    const second = await client.sample([4242])
    expect(second?.cpuTemp).toBe(74)
    expect(second?.gpuTemp).toBe(66)
    expect(second?.modelMetrics?.memoryBytes).toBe(768000)
    expect(second?.modelMetrics?.gpu).toBeCloseTo(35, 1)
    expect(second?.modelMetrics?.cpu).toBeGreaterThan(0)
    expect(second?.modelMetrics?.cpu).toBeLessThanOrEqual(100)
  })

  it('recovers cleanly when the helper exits unexpectedly', async () => {
    const script = createMockHelperScript(`process.exit(1);`)
    client = new InferenceMetricsClient(() => script)
    expect(await client.sample([1234])).toBeUndefined()
  })
})
