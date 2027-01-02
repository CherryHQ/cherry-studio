import { randomUUID } from 'node:crypto'

import type { CloudLink, LinkListener } from '../cloudLink'
import { readQwenAsrMessage } from './qwenAsrEvents'
import { toQwenLanguage } from './qwenAsrLanguages'
import { QwenAsrTranscript } from './QwenAsrTranscript'
import { openQwenSocket, type QwenService, warnUnreadable } from './qwenSocket'

export const QWEN_ASR_MODEL = 'qwen-audio-4-asr-streaming'

/** One connection of Qwen Audio ASR, which writes down what it hears in any of the languages. */
export function openQwenAsrLink(
  service: QwenService,
  languages: readonly string[],
  listener: LinkListener,
  signal: AbortSignal
): Promise<CloudLink> {
  const taskId = randomUUID()
  return openQwenSocket(
    service,
    (connection) => {
      const transcript = new QwenAsrTranscript((utterance) => listener.utterance(utterance))
      return {
        opened: () => connection.send(runTask(taskId, languages)),
        receive(text) {
          const message = readQwenAsrMessage(text)
          switch (message.kind) {
            case 'started':
              return connection.ready()
            case 'finished':
              return connection.finished()
            case 'failed':
              return connection.report(message)
            case 'sentence':
              return transcript.apply(message.sentence)
            case 'broken':
              warnUnreadable(message.type)
          }
        },
        sound: (pcm) => pcm,
        finish: { header: header('finish-task', taskId), payload: { input: {} } }
      }
    },
    listener,
    signal
  )
}

const header = (action: string, taskId: string) => ({ action, task_id: taskId, streaming: 'duplex' })

const runTask = (taskId: string, languages: readonly string[]) => ({
  header: header('run-task', taskId),
  payload: {
    task_group: 'audio',
    task: 'asr',
    function: 'recognition',
    model: QWEN_ASR_MODEL,
    parameters: {
      format: 'pcm',
      sample_rate: 16_000,
      language_hints: languages.map(toQwenLanguage),
      // Otherwise the service hangs up while nobody speaks.
      heartbeat: true
    },
    input: {}
  }
})
