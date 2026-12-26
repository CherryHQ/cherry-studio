import { mkdir, stat, statfs } from 'node:fs/promises'

async function volume(dir: string) {
  await mkdir(dir, { recursive: true })
  const [directory, space] = await Promise.all([stat(dir), statfs(dir)])
  return { device: directory.dev, free: space.bavail * space.bsize }
}

export async function assertChatDownloadSpace(
  size: { weights: number; archives: number; extracted: number },
  modelDir: string,
  runtimeDir: string
): Promise<void> {
  const weights = await volume(modelDir)
  const runtime = size.archives || size.extracted ? await volume(runtimeDir) : weights
  // Compressed archives are removed once installation completes, before the weights are fetched.
  const sameVolume = runtime.device === weights.device
  const required = size.extracted + Math.max(size.archives, sameVolume ? size.weights : 0)
  if (runtime.free < required || weights.free < size.weights) {
    throw Object.assign(new Error('Insufficient disk space for local chat installation'), { code: 'ENOSPC' })
  }
}
