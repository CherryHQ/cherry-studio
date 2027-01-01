import { describe, expect, it } from 'vitest'

import type { CaptionSpeaker } from '@shared/ai/interpretation'

import { checkPoint } from '../checkPoints'
import { prepareMeeting } from '../meeting'
import { plainText, shortTranscript } from './standInModel'

const SPEAKERS: Record<string, CaptionSpeaker> = {
  Mira: { id: 'mira', number: 1, name: 'Mira', match: 'matched' },
  小李: { id: 'li', number: 2, name: '小李', match: 'manual' },
  somebody: { id: 'somebody', number: 3, match: 'unsure' }
}

/** Each sentence begins with its speaker. All of them are sources of the task. */
function ownerOf(talk: readonly string[], owner: string, lang: string) {
  const sentences = talk.map((line) => {
    const [speaker, original] = line.split(': ')
    return { original, lang, speaker: SPEAKERS[speaker] }
  })
  const meeting = prepareMeeting(shortTranscript(sentences))
  const label = meeting.speakers.find(({ id }) => id === SPEAKERS[owner]?.id)?.label
  const result = checkPoint(
    { section: 'tasks', text: 'Do it', owner: label ?? owner, sources: talk.map((_, index) => index + 1) },
    { meeting, language: 'en-US', range: { context: 0, end: talk.length } }
  )
  if ('problem' in result) throw new Error(result.problem)
  return result.point.owner && plainText(result.point.owner)
}

describe('the owner of a task', () => {
  it.each([
    ['takes it on', 'somebody', ['Mira: Who orders the stands?', 'somebody: I’ll do it.'], 'en'],
    ['takes it on', 'somebody', ['Mira: 谁来订架子？', 'somebody: 我来吧。'], 'zh'],
    ['takes it on', 'somebody', ['Mira: 誰がやりますか。', 'somebody: 私がやります。'], 'ja'],
    ['takes it on among other words', 'Mira', ['Mira: 我有模板，海报我来做。', 'somebody: 写上时间。'], 'zh'],
    ['is given it', 'Mira', ['Mira: 这件事交给我。', 'somebody: 谢谢。'], 'zh'],
    ['agrees when asked', 'somebody', ['Mira: Could you send the list?', 'somebody: Sure.'], 'en'],
    ['agrees when asked', 'somebody', ['Mira: 你能发一下名单吗？', 'somebody: 好的。'], 'zh'],
    ['is named for it', 'Anna', ['Mira: Anna should call the printer.', 'somebody: Yes.'], 'en'],
    ['is named for it and agrees without a name', 'Anna', ['Mira: Anna, could you call?', 'somebody: Sure.'], 'en'],
    ['is a speaker who is named for it', '小李', ['Mira: 小李去订架子吧。', '小李: 好。'], 'zh'],
    ['speaks alone', 'Mira', ['Mira: 订架子，周五之前。'], 'zh'],
    ['speaks alone in a language that is not understood', 'Mira', ['Mira: Die Liste geht am Freitag raus.'], 'de']
  ])('stays when somebody %s: %s, %j', (_, owner, talk, lang) => {
    expect(ownerOf(talk, owner, lang)).toBe(SPEAKERS[owner] ? `<${SPEAKERS[owner].id}>` : owner)
  })

  it.each([
    [
      'only speaks in a source',
      'somebody',
      ['Mira: I will write to the city.', 'somebody: The plan is missing.'],
      'en'
    ],
    ['asks somebody else', 'Mira', ['Mira: Could you send the list?', 'somebody: Sure.'], 'en'],
    ['asks somebody else who does not answer', 'Mira', ['Mira: 你去订架子。'], 'zh'],
    ['wants to be given something', 'Mira', ['Mira: 给我发一下名单。', 'somebody: 名单旧了。'], 'zh'],
    ['only has an opinion', 'Mira', ['Mira: I think somebody should order them.', 'somebody: Right.'], 'en'],
    ['only has an opinion', 'Mira', ['Mira: 我觉得应该有人去订。', 'somebody: 同意。'], 'zh'],
    ['only has an opinion', 'Mira', ['Mira: 私もそう思います。', 'somebody: そうですね。'], 'ja'],
    ['refuses', 'Mira', ["Mira: I can't do it this week.", 'somebody: Then it has to wait.'], 'en'],
    ['speaks for everybody', 'Mira', ['Mira: 我们周五之前订。', 'somebody: 好。'], 'zh'],
    ['is one of two who take something on', 'Mira', ['Mira: 我订架子。', 'somebody: 我写海报。'], 'zh'],
    ['says something while somebody is named', 'Mira', ['Mira: 小李去订架子吧。', '小李: 架子很贵。'], 'zh'],
    ['is only mentioned', 'Anna', ['Mira: Anna said the printer is broken.', 'somebody: Too bad.'], 'en'],
    ['is going to be asked', 'Anna', ['Mira: I will ask Anna to call the printer.'], 'en'],
    ['is the one to ask', 'Anna', ['Mira: We should ask Anna for the keys.', 'somebody: Yes.'], 'en'],
    ['is spoken to', 'Anna', ['Mira: Anna, I will call the printer.'], 'en'],
    ['was never named, next to a speaker', 'somebody and Peter', ['somebody: I will call the printer.'], 'en'],
    ['cannot be told from the words', 'Mira', ['Mira: Ich schicke die Liste.', 'somebody: Gut.'], 'de']
  ])('is left out when somebody %s: %s, %j', (_, owner, talk, lang) => {
    expect(ownerOf(talk, owner.replace('somebody and', '@S1 and'), lang)).toBeUndefined()
  })
})
