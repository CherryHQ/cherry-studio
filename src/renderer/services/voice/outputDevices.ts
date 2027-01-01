export interface OutputDevice {
  readonly deviceId: string
  readonly label: string
}

/** Stands for the system's default when nobody can say which device that is. */
export const UNKNOWN_DEFAULT_OUTPUT = 'default'

const ALIASES = ['default', 'communications']

const isDevice = ({ deviceId }: OutputDevice) => Boolean(deviceId) && !ALIASES.includes(deviceId)

async function listOutputs(): Promise<MediaDeviceInfo[]> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices.filter(({ kind }) => kind === 'audiooutput')
}

export async function enumerateOutputDevices(): Promise<readonly OutputDevice[]> {
  return (await listOutputs()).filter(isDevice).map(({ deviceId, label }) => ({ deviceId, label }))
}

/**
 * Returns the ID of the device on which sound comes out: the chosen one, or the system's default for null.
 * Null if the chosen one is missing or there is no output at all.
 */
export async function resolveOutputDevice(chosen: string | null): Promise<string | null> {
  const outputs = await listOutputs()
  if (chosen !== null) return outputs.some(({ deviceId }) => deviceId === chosen) ? chosen : null
  if (!outputs.length) return null

  const standard = outputs.find(({ deviceId }) => deviceId === 'default')
  if (!standard?.groupId) return UNKNOWN_DEFAULT_OUTPUT
  const group = outputs.filter((output) => isDevice(output) && output.groupId === standard.groupId)
  if (group.length === 1) return group[0].deviceId
  // Loudspeakers and a headphone socket can share a group, and a wrong guess would mark loudspeakers as headphones.
  const named = group.filter(({ label }) => label && standard.label.endsWith(label))
  return named.length === 1 ? named[0].deviceId : UNKNOWN_DEFAULT_OUTPUT
}

export function subscribeOutputDevices(onChange: () => void): () => void {
  navigator.mediaDevices.addEventListener('devicechange', onChange)
  return () => navigator.mediaDevices.removeEventListener('devicechange', onChange)
}
