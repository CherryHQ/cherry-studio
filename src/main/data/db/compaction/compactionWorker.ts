import fs from 'node:fs'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'

import { isCompactionJobName, isCompactionPending } from './compactionJob'
import { prepareCompaction } from './prepareCompaction'

const [, , live, job, parentArg] = process.argv

async function waitForExit(parentPid: number, job: string): Promise<boolean> {
  for (let i = 0; i < 120 && isCompactionPending(job); i++) {
    try {
      process.kill(parentPid, 0)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
    await setTimeout(250)
  }
  return false
}

async function run(): Promise<void> {
  const parentPid = Number(parentArg)
  if (
    !live ||
    !job ||
    !path.isAbsolute(live) ||
    !path.isAbsolute(job) ||
    !isCompactionJobName(path.basename(job)) ||
    !Number.isSafeInteger(parentPid) ||
    parentPid <= 0
  ) {
    return
  }
  if (!fs.lstatSync(job, { throwIfNoEntry: false })?.isDirectory() || !isCompactionPending(job)) return

  let ready = false
  try {
    if (await waitForExit(parentPid, job)) ready = prepareCompaction(live, job)
  } finally {
    if (!ready) await fs.promises.rm(job, { recursive: true, force: true })
  }
}

void run().catch(() => {
  process.exitCode = 1
})
