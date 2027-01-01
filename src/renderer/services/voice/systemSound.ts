import { ipcApi } from '@renderer/ipc'
import type { InterpretationSystemSoundState } from '@shared/ai/interpretation'

/** A track that lives this long without delivering anything was still allowed: perhaps nothing plays. */
const LIVE_MS = 5_000
const DELIVERY_CHECK_MS = 200

/** Missing in TypeScript's types. Undefined where the browser does not count. */
export const deliveredFrames = (track?: MediaStreamTrack): number | undefined =>
  (track as { readonly stats?: { readonly deliveredFrames?: number } } | undefined)?.stats?.deliveredFrames

/** The browser's answer for an opened source. It is false where the system cannot do it, even though it was asked. */
export const isOwnSoundExcluded = (stream: MediaStream): boolean =>
  (stream.getAudioTracks()[0]?.getSettings() as { readonly restrictOwnAudio?: boolean } | undefined)
    ?.restrictOwnAudio === true

/** What the computer plays, without this application where the system can leave it out. Only works when it is granted. */
export function openSystemSound(
  mediaDevices: Pick<MediaDevices, 'getDisplayMedia'> = navigator.mediaDevices
): Promise<MediaStream> {
  const audio = {
    restrictOwnAudio: true,
    autoGainControl: false,
    noiseSuppression: false,
    echoCancellation: false
  } as MediaTrackConstraints
  return mediaDevices.getDisplayMedia({ audio, video: false })
}

/**
 * Finds out whether the system allows system sound and whether this application's own sound is left out. Makes macOS
 * ask if it has not yet. Keeps no audio.
 */
export async function checkSystemSound(): Promise<InterpretationSystemSoundState> {
  const check = await ipcApi.request('ai.interpretation.system_sound.begin_check')
  return answerSystemSoundCheck(check.checkId)
}

/** For a check that the main process began. */
export async function answerSystemSoundCheck(checkId: string): Promise<InterpretationSystemSoundState> {
  const result = await trySystemSound()
  return ipcApi.request('ai.interpretation.system_sound.finish_check', { checkId, ...result })
}

async function trySystemSound(): Promise<{ allowed: boolean; ownSoundExcluded: boolean }> {
  const refused = { allowed: false, ownSoundExcluded: false }
  let stream: MediaStream
  try {
    stream = await openSystemSound()
  } catch {
    return refused
  }
  const [track] = stream.getAudioTracks()
  const openedAt = performance.now()
  try {
    // Without permission there is no error, only a track that has ended.
    while (track && track.readyState !== 'ended') {
      if (deliveredFrames(track) || performance.now() - openedAt >= LIVE_MS) {
        return { allowed: true, ownSoundExcluded: isOwnSoundExcluded(stream) }
      }
      await new Promise((resolve) => setTimeout(resolve, DELIVERY_CHECK_MS))
    }
    return refused
  } finally {
    for (const each of stream.getTracks()) each.stop()
  }
}
