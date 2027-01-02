import type { CloudLink, LinkListener } from '../cloudLink'
import { readQwenMessage } from './qwenEvents'
import { openQwenSocket, type QwenService, warnUnreadable } from './qwenSocket'
import { QwenTranscript } from './QwenTranscript'

/** One connection of Qwen LiveTranslate, which translates everything it hears into one language. */
export function openQwenLink(
  service: QwenService,
  target: string,
  listener: LinkListener,
  signal: AbortSignal
): Promise<CloudLink> {
  return openQwenSocket(
    service,
    (connection) => {
      const transcript = new QwenTranscript((utterance) => listener.utterance(utterance))
      return {
        receive(text) {
          const message = readQwenMessage(text)
          if (message.kind === 'broken') warnUnreadable(message.type)
          if (message.kind !== 'event') return
          const { event } = message
          switch (event.type) {
            case 'session.created':
              return connection.send(sessionUpdate(target))
            case 'session.updated':
              return connection.ready()
            case 'session.finished':
              return connection.finished()
            case 'error':
              return connection.report(
                { code: event.error.code ?? undefined, message: event.error.message ?? undefined },
                true
              )
            default:
              transcript.apply(event)
          }
        },
        sound: (pcm) => ({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') }),
        finish: { type: 'session.finish' },
        checkOverdue: () => transcript.checkOverdue()
      }
    },
    listener,
    signal
  )
}

const sessionUpdate = (target: string) => ({
  type: 'session.update',
  session: {
    input_modalities: ['audio'],
    output_modalities: ['text'],
    audio: {
      input: {
        format: { type: 'pcm', sample_rate: 16_000 },
        turn_detection: { type: 'speaker_detection', threshold: 0.5 }
      }
    },
    translation: { language: target }
  }
})
