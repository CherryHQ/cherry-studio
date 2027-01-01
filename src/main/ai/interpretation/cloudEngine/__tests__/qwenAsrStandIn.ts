import type { IncomingMessage } from 'node:http'

import type { WebSocket } from 'ws'

import { StandInServer } from './standInServer'

/** Text, start, end, and whether the word is fixed. Marks after the word are sent apart from it, as the service does. */
export type Word = readonly [text: string, startMs: number, endMs: number, fixed?: boolean]

interface TaskFailure {
  readonly code: string
  readonly message: string
}

interface RunTask {
  readonly model: string
  readonly parameters: Record<string, unknown>
}

/**
 * Speaks the documented protocol of Qwen Audio ASR on this computer. Tests decide what it hears; it only answers by
 * itself where the documentation says so.
 * https://platform.qianwenai.com/docs/api-reference/speech-recognition/qwen-audio-asr-streaming/server-events
 */
export class QwenAsrStandIn extends StandInServer<AsrConnection, TaskFailure> {
  static open(): Promise<QwenAsrStandIn> {
    return new QwenAsrStandIn((...connection) => new AsrConnection(...connection)).listen()
  }

  get latest(): AsrConnection {
    const connection = this.connections.at(-1)
    if (!connection) throw new Error('Nobody has connected')
    return connection
  }
}

export class AsrConnection {
  readonly path: string
  readonly authorization?: string
  task?: RunTask
  taskId?: string
  /** Every sample that arrived, as 16-bit integers. */
  readonly sound: number[] = []
  /** Sound that came before the task began, which the service would not understand. */
  soundTooEarly = 0
  finishing = false
  isOpen = true
  /** Receives, but neither answers nor says anything by itself. */
  frozen = false
  private isReady = false

  constructor(
    private readonly socket: WebSocket,
    request: IncomingMessage,
    private readonly refusal?: TaskFailure,
    private readonly hesitates = false
  ) {
    this.path = request.url!
    this.authorization = request.headers.authorization
    socket.on('message', (data, isBinary) => this.receive(data as Buffer, isBinary))
    socket.on('ping', (data) => {
      if (!this.frozen) socket.pong(data)
    })
    socket.on('close', () => (this.isOpen = false))
  }

  get soundMs(): number {
    return this.sound.length / 16
  }

  /** What was understood so far of an open sentence, or all of it with an end. */
  hears(id: number, text: string, words: readonly Word[], end?: { readonly language?: string }): void {
    this.result({
      sentence_id: id,
      begin_time: words[0]?.[1] ?? 0,
      end_time: end ? (words.at(-1)?.[2] ?? 0) : null,
      text,
      channel_id: 0,
      sentence_end: !!end,
      ...(end?.language && { language: end.language }),
      words: words.map(([word, startMs, endMs, fixed = !!end]) => {
        const [, letters, punctuation] = /^(.*?)(\p{P}*)$/su.exec(word)!
        return { begin_time: startMs, end_time: endMs, text: letters, punctuation, fixed, speaker_id: null }
      })
    })
  }

  /** What the service says while nobody speaks. */
  beats(): void {
    this.result({
      sentence_id: 0,
      begin_time: 0,
      end_time: null,
      text: '',
      sentence_end: false,
      heartbeat: true,
      words: []
    })
  }

  accept(): void {
    this.isReady = true
    this.send('task-started')
  }

  finish(): void {
    this.send('task-finished', {}, { usage: { duration: Math.round(this.soundMs / 1_000) } })
  }

  fail({ code, message }: TaskFailure): void {
    this.send('task-failed', { error_code: code, error_message: message })
    this.socket.close(1007, '')
  }

  say(text: string): void {
    this.socket.send(text)
  }

  /** The line breaks without a word. */
  drop(): void {
    this.socket.terminate()
  }

  private result(sentence: object): void {
    const output = { sentence, text: '', request_id: this.taskId }
    this.send('result-generated', {}, { output: { ...output, output } })
  }

  private send(event: string, header: object = {}, payload: object = {}): void {
    if (this.socket.readyState !== this.socket.OPEN) return
    this.socket.send(JSON.stringify({ header: { task_id: this.taskId, event, attributes: {}, ...header }, payload }))
  }

  private receive(data: Buffer, isBinary: boolean): void {
    if (isBinary) {
      if (!this.isReady) this.soundTooEarly += data.length / 2
      for (let at = 0; at < data.length; at += 2) this.sound.push(data.readInt16LE(at))
      return
    }
    const { header, payload } = JSON.parse(data.toString())
    if (header.action === 'run-task') {
      this.taskId = header.task_id
      this.task = payload
      if (this.refusal) this.fail(this.refusal)
      else if (!this.hesitates) this.accept()
    } else if (header.action === 'finish-task' && header.task_id === this.taskId) {
      this.finishing = true
    }
  }
}
