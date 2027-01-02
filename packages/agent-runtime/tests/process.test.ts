import { once } from 'node:events'

import { expect, it } from 'vitest'

import { spawnLocalAgentStdio } from '../src/stdio'

const launch = { executable: process.execPath, args: [], cwd: process.cwd(), env: { FIXTURE: 'from host' } }

it('distinguishes failed spawn from a child exit and allows cleanup', async () => {
  const child = spawnLocalAgentStdio({ ...launch, executable: process.execPath + '.missing' })
  expect(await child.closed).toMatchObject({ kind: 'spawn-failed', error: { code: 'ENOENT' } })
  await child.closeAndJoin()
})

it('delivers exact argv and env and drains stdin before joining concurrent closes', async () => {
  const arg = 'a "quoted" & value'
  const child = spawnLocalAgentStdio(
    {
      ...launch,
      args: [
        '-e',
        `process.stdin.resume().on('end',()=>process.exit(12)); console.log(process.env.FIXTURE,process.argv[1])`,
        arg
      ]
    },
    true
  )
  try {
    const [data] = await once(child.stdout, 'data')
    expect(data.toString().trim()).toBe('from host ' + arg)
    await Promise.all([child.closeAndJoin(), child.closeAndJoin()])
    expect(await child.closed).toMatchObject({ kind: 'exited', code: 12 })
  } finally {
    await child.closeAndJoin()
  }
})

it('forces a stalled process to exit after SIGTERM', async () => {
  const child = spawnLocalAgentStdio({
    ...launch,
    args: ['-e', `process.on('SIGTERM',()=>{});setInterval(()=>{},1000);console.log('ready')`]
  })
  try {
    await once(child.stdout, 'data')
  } finally {
    await child.closeAndJoin()
  }
  expect(await child.closed).toMatchObject({
    kind: 'exited',
    ...(process.platform !== 'win32' && { signal: 'SIGKILL' })
  })
})
