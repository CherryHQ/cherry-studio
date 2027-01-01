import type { IncomingMessage } from 'node:http'

import type { WebSocket } from 'ws'

import { type HttpRefusal, StandInServer } from './standInServer'

const PREFIX = 'conversation.item.input_audio_transcription'

/** The service can also turn a connection away with one of two messages after it exists. */
type MessageRefusal =
  | { readonly error: { readonly code?: string; readonly message?: string } }
  | { readonly closeCode: number; readonly reason: string }

export type Refusal = HttpRefusal | MessageRefusal

/**
 * Speaks the documented protocol of Qwen LiveTranslate on this computer. Tests decide what it hears and says; it
 * only answers by itself where the documentation says so.
 * https://help.aliyun.com/zh/model-studio/live-translator-server-events
 */
export class QwenStandIn extends StandInServer<Connection, MessageRefusal> {
  static open(): Promise<QwenStandIn> {
    return new QwenStandIn((...connection) => new Connection(...connection)).listen()
  }

  /** The latest connection that translates into this language. */
  find(target: string): Connection | undefined {
    return this.connections.findLast((candidate) => candidate.target === target)
  }

  into(target: string): Connection {
    const connection = this.find(target)
    if (!connection) throw new Error(`No connection into ${target}`)
    return connection
  }
}

export class Connection {
  readonly path: string
  readonly authorization?: string
  settings?: { output_modalities: string[]; translation: { language: string } }
  /** Every sample that arrived, as 16-bit integers. */
  readonly sound: number[] = []
  /** Sound that came before the settings were accepted, which the service would not understand. */
  soundTooEarly = 0
  finishing = false
  isOpen = true
  /** Receives, but neither answers nor says anything by itself. */
  frozen = false
  private isReady = false

  constructor(
    private readonly socket: WebSocket,
    request: IncomingMessage,
    private readonly refusal?: MessageRefusal,
    private readonly hesitates = false
  ) {
    this.path = request.url!
    this.authorization = request.headers.authorization
    socket.on('message', (data) => this.receive(JSON.parse((data as Buffer).toString())))
    socket.on('ping', (data) => {
      if (!this.frozen) socket.pong(data)
    })
    socket.on('close', () => (this.isOpen = false))
    this.send({ type: 'session.created', session: { object: 'realtime.session', translation: { language: 'en' } } })
  }

  get target(): string | undefined {
    return this.settings?.translation.language
  }

  get soundMs(): number {
    return this.sound.length / 16
  }

  send(event: object): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify({ event_id: 'event_1', ...event }))
  }

  accept(): void {
    this.isReady = true
    this.send({ type: 'session.updated', session: this.settings })
  }

  starts(id: string, atMs: number, speaker = 0): void {
    this.send({ type: 'input_audio_buffer.speech_started', item_id: id, audio_start_ms: atMs, speaker_id: speaker })
  }

  stops(id: string, atMs: number): void {
    this.send({ type: 'input_audio_buffer.speech_stopped', item_id: id, audio_end_ms: atMs })
  }

  hears(id: string, delta: string): void {
    this.send({ type: `${PREFIX}.delta`, item_id: id, content_index: 0, delta })
  }

  heard(id: string, transcript: string, language: string): void {
    this.send({ type: `${PREFIX}.completed`, item_id: id, content_index: 0, transcript, language, emotion: '' })
  }

  hearsNothing(id: string): void {
    this.send({ type: `${PREFIX}.failed`, item_id: id, content_index: 0, error: { code: 'asr', message: 'failed' } })
  }

  /** Opens the answer to an utterance. Its text and its end use other IDs. */
  answers(id: string): void {
    const item = { id: `${id}-t`, object: 'realtime.item', type: 'message', status: 'in_progress', role: 'assistant' }
    this.send({ type: 'response.created', response: { id: `${id}-r`, status: 'in_progress', output: [] } })
    this.send({ type: 'response.output_item.added', response_id: `${id}-r`, output_index: 0, item })
    this.send({ type: 'conversation.item.created', previous_item_id: id, item: { ...item, content: [] } })
  }

  translates(id: string, delta: string): void {
    this.send({ type: 'response.text.delta', response_id: `${id}-r`, item_id: `${id}-t`, content_index: 0, delta })
  }

  translated(id: string, text: string, status = 'completed'): void {
    this.send({ type: 'response.text.done', response_id: `${id}-r`, item_id: `${id}-t`, content_index: 0, text })
    const output = [{ id: `${id}-t`, type: 'message', status, role: 'assistant', content: [{ type: 'text', text }] }]
    const usage = { total_tokens: 56, input_tokens: 47, output_tokens: 9 }
    this.send({ type: 'response.done', response: { id: `${id}-r`, status, output, usage } })
  }

  /** A whole utterance at once. */
  says(id: string, [startMs, endMs]: [number, number], [original, language]: [string, string], translation: string) {
    this.starts(id, startMs)
    this.hears(id, original)
    this.answers(id)
    this.translates(id, translation)
    this.stops(id, endMs)
    this.heard(id, original, language)
    this.translated(id, translation)
  }

  finish(): void {
    this.send({ type: 'session.finished' })
  }

  close(code: number, reason: string): void {
    this.socket.close(code, reason)
  }

  /** The line breaks without a word. */
  drop(): void {
    this.socket.terminate()
  }

  private receive(message: { type: string; audio?: string; session?: Connection['settings'] }): void {
    switch (message.type) {
      case 'session.update':
        this.settings = message.session
        if (this.refusal && 'error' in this.refusal) {
          this.send({ type: 'error', error: { type: 'invalid_request_error', ...this.refusal.error } })
          this.close(1007, '')
        } else if (this.refusal) {
          this.close(this.refusal.closeCode, this.refusal.reason)
        } else if (!this.hesitates) {
          this.accept()
        }
        return
      case 'input_audio_buffer.append': {
        const pcm = Buffer.from(message.audio!, 'base64')
        if (!this.isReady) this.soundTooEarly += pcm.length / 2
        for (let at = 0; at < pcm.length; at += 2) this.sound.push(pcm.readInt16LE(at))
        return
      }
      case 'session.finish':
        this.finishing = true
    }
  }
}
