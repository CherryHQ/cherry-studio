import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'

import * as z from 'zod'

import { runUsageCommand, withStartupSignal, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

const ready = z.object({ url: z.string() })
const plugins = z.object({ data: z.array(z.object({ id: z.string() })) })
const legacySkills = z.array(z.object({ name: z.string(), description: z.string().optional() }))
const skills = z.object({
  data: z.array(z.object({ id: z.string(), description: z.string().optional() }))
})

export async function readOpenCodeSkills(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  deadline.throwIfAborted()
  const password = randomBytes(32).toString('base64url')
  const server = spawn({
    ...launch,
    args: ['serve', '--stdio', '--port', '0'],
    env: { ...launch.env, OPENCODE_PASSWORD: password, OPENCODE_CLIENT: 'acp' }
  })
  const lines = createInterface({ input: server.stdout })
  server.stderr.resume()
  try {
    return await withStartupSignal(
      deadline,
      async () => {
        const output = await lines[Symbol.asyncIterator]().next()
        if (output.done) {
          const legacy = await runUsageCommand(
            { ...launch, args: ['debug', 'skill'] },
            spawn,
            deadline,
            8 * 1024 * 1024
          )
          return legacy.ok
            ? legacySkills
                .parse(JSON.parse(legacy.stdout))
                .flatMap(({ name, description }) =>
                  /^[\w.-]+$/.test(name) ? [{ name, description: description ?? '' }] : []
                )
            : []
        }
        const endpoint = new URL(ready.parse(JSON.parse(output.value)).url)
        if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || !endpoint.port)
          return []

        const query = new URLSearchParams({ 'location[directory]': launch.cwd })
        const headers = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` }
        async function get(route: string): Promise<unknown> {
          const response = await fetch(new URL(`/api/${route}?${query}`, endpoint), {
            headers,
            redirect: 'error',
            signal: deadline
          })
          if (!response.ok) throw new Error(`OpenCode catalog HTTP ${response.status}`)
          return response.json()
        }

        // OpenCode registers Skills asynchronously when it activates the location's plugins.
        while (!plugins.parse(await get('plugin')).data.some(({ id }) => id === 'opencode.config.skill')) {
          await setTimeout(80, undefined, { signal: deadline })
        }
        return skills
          .parse(await get('skill'))
          .data.flatMap(({ id, description }) =>
            /^[\w.-]+$/.test(id) ? [{ name: id, description: description ?? '' }] : []
          )
      },
      () => server.closeAndJoin()
    )
  } finally {
    lines.close()
    await server.closeAndJoin()
  }
}
