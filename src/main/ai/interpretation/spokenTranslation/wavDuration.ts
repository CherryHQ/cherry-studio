import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'

/** Length of a WAV file of any format. */
export function wavDurationMs(audio: Uint8Array): number {
  const file = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  let bytesPerSecond = 0
  for (let offset = 12; offset + 8 <= file.length;) {
    const name = file.toString('latin1', offset, offset + 4)
    const size = file.readUInt32LE(offset + 4)
    if (name === 'fmt ' && offset + 20 <= file.length) bytesPerSecond = file.readUInt32LE(offset + 16)
    if (name === 'data' && bytesPerSecond > 0) {
      return (Math.min(size, file.length - offset - 8) / bytesPerSecond) * 1_000
    }
    offset += 8 + size + (size % 2)
  }
  throw new VoiceRuntimeError('invalid_audio')
}
