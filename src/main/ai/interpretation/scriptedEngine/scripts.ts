import type { InterpretationListeningState } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import type { EngineSpeaker } from '../engineTypes'

/** One step of recognition or translation. `heard` is a mistake shown until the chunk settles as `settled`. */
export type ScriptChunk = string | { readonly heard: string; readonly settled: string }

export interface ScriptLine {
  readonly type: 'line'
  readonly speaker: EngineSpeaker
  readonly source: { readonly lang: string; readonly chunks: readonly ScriptChunk[] }
  readonly translation: { readonly lang: string; readonly chunks: readonly ScriptChunk[] }
}

export type ScriptStep =
  | ScriptLine
  | { readonly type: 'quiet'; readonly listening: Exclude<InterpretationListeningState, 'speech'>; readonly ms: number }
  | { readonly type: 'disconnect'; readonly ms: number }
  /** Fails while the previous line is still being translated. */
  | { readonly type: 'fail'; readonly reason: InterpretationErrorReason }

const lin: EngineSpeaker = { id: 'speaker-1', name: 'Lin', match: 'matched' }
const guest: EngineSpeaker = { id: 'speaker-2', match: 'none' }
const maybeAda: EngineSpeaker = { id: 'speaker-3', name: 'Ada', match: 'unsure' }

const zh = (...chunks: ScriptChunk[]) => ({ lang: 'zh', chunks })
const en = (...chunks: ScriptChunk[]) => ({ lang: 'en', chunks })

const opening: readonly ScriptStep[] = [
  {
    type: 'line',
    speaker: lin,
    source: zh('大家好，', '今天', '我们', '聊聊', '社区', { heard: '画园', settled: '花园' }, '的', '开放日。'),
    translation: en('Hello', ' everyone.', ' Today', " we'll", ' talk', ' about', ' the', ' garden', ' open', ' day.')
  },
  {
    type: 'line',
    speaker: guest,
    source: en('How', ' many', ' visitors', ' came', ' last', { heard: ' ear', settled: ' year' }, '?'),
    translation: zh('去年', '来了', '多少', { heard: '客人', settled: '参观者' }, '？')
  },
  {
    type: 'line',
    speaker: lin,
    source: zh('大约', '三百', '人。'),
    translation: en('About', ' three', ' hundred.')
  }
]

const planning: readonly ScriptStep[] = [
  {
    type: 'line',
    speaker: maybeAda,
    source: en(
      'We',
      ' should',
      ' keep',
      ' the',
      { heard: ' sheep', settled: ' ship' },
      '-shaped',
      ' planter',
      ' near',
      ' the',
      ' gate,',
      ' because',
      ' children',
      ' love',
      ' climbing',
      ' on',
      ' it',
      ' while',
      ' their',
      ' parents',
      ' read',
      ' the',
      ' map.'
    ),
    translation: zh(
      '我们',
      '应该',
      '把',
      { heard: '羊形', settled: '船形' },
      '花坛',
      '留在',
      '大门',
      '附近，',
      '因为',
      '家长',
      '看地图',
      '的时候，',
      '孩子们',
      '喜欢',
      '爬上去玩。'
    )
  },
  {
    type: 'line',
    speaker: lin,
    source: zh('好，', '那', '浇水', '由', '谁', '负责？'),
    translation: en('Good.', ' Then', ' who', ' takes', ' care', ' of', ' the', ' watering?')
  },
  {
    type: 'line',
    speaker: guest,
    source: en('I', ' can', ' do', ' it.'),
    translation: zh('我', '可以', '来做。')
  }
]

const quiet: readonly ScriptStep[] = [
  { type: 'quiet', listening: 'silence', ms: 4_000 },
  { type: 'quiet', listening: 'noise', ms: 3_000 }
]

/** Corrections, changes of speaker, silence, noise and a dead microphone. */
export const conversationScript: readonly ScriptStep[] = [
  ...opening,
  ...quiet,
  ...planning,
  { type: 'quiet', listening: 'no-signal', ms: 12_000 }
]

/** The same conversation with a connection gap in the middle. */
export const reconnectingScript: readonly ScriptStep[] = [
  ...opening,
  { type: 'disconnect', ms: 5_000 },
  ...planning,
  ...quiet
]

export const failingScript: readonly ScriptStep[] = [...opening, { type: 'fail', reason: 'engine_failed' }]
