import type { MeetingSpeaker, Sentence } from './meeting'
import { comparable, isNamed, namePattern } from './names'

/** Somebody speaks of themselves. 给我 and 告诉我 ask somebody else, but 交给我 does not. */
const SELF =
  /\bI(?=['\s])|\b(?:[Ll]et|[Ll]eave (?:it|that|this) to) me\b|(?<!(?<!交)给|帮|告诉|跟|和|对|问|找|教|陪|叫|替|为|比)我|[私僕俺]|やります|[てと]おきます|担当します|お送りします|いたします/g
/** After "I" or a name: somebody thinks, says, has or refuses something, and does not take it on. */
const NOT_ACTING = new RegExp(
  [
    "(?:n't|'s\\b(?! (?:going to|\\w+ing)\\b)|(?:'m| am| is)\\b(?! (?:going to|on it|\\w+ing)\\b))",
    "(?:'ll|'d)?(?: (?:really|just|also|still|already|do|did|does|can|could|will|would))* (?:not|never|(?:do|did|does|wo|could|would|has|have|is|was)n't|can't|cannot|thinks?|thought|guess|believes?|knows?|knew|means?|meant|agrees?|hopes?|wonders?|suppose|doubt|says?|said|told|asked|heard|saw|was|were|had|has|have(?! to)|likes?|loves?|feels?|understands?|remembers?|wish|(?:need|want) you)\\b",
    '[也还就都其实真的一直已经]*(?:们|不|没|觉得|认为|以为|知道|同意|记得|听|看[到见过]|担心|希望|建议|相信|感觉|喜欢|明白|理解|说|提到|问[过了能是有为]|想(?![来去做办])|有|是|的|在|这[边里](?![来去会可负]))',
    '(?:[がはも][^。！？]*(?:思い|思う|知り|知ら|賛成|好き|分かり|わかり|ません|ない)|たち|達|の|か)'
  ]
    .map((words) => `^${words}`)
    .join('|')
)
/** Before a name: something is asked of, told or given to this person. */
const IS_OBJECT =
  /(?:\b(?:ask|asked|tell|told|call|thanks?|with|for|from|to|about) |(?<!交)给|问|找|跟|告诉|联系|通知|谢谢|感谢|对)$/
const ADDRESSES = /\byou\b|[你您]|お願い|ください|くれ(?:ます|る|ない)|もらえ|いただけ/i
const AGREES =
  /^(?:(?:sure|yes|yeah|yep|ok|okay|of course|no problem|will do|gladly|all right|alright|certainly|absolutely)\b|(?:好[的啊吧呀]?|行[啊吧]?|嗯|对|是的?|可以|没问题|没事|当然|はい|了解|承知|わかりました|分かりました|いいですよ|もちろん)(?![\p{Script=Han}]))/iu

const plain = (text: string) => text.normalize('NFKC').replaceAll('’', "'")

const acts = (text: string, subject: RegExp) =>
  [...text.matchAll(subject)].some(
    ({ 0: found, index }) => !NOT_ACTING.test(text.slice(index + found.length)) && !IS_OBJECT.test(text.slice(0, index))
  )

/** "I will …", "let me …", 我来… */
const takesItOn = ({ understood }: Sentence) => understood.some((text) => acts(plain(text), SELF))

/** "Sure", right after somebody else asked for it. */
const agreesToIt = ({ number, speaker, understood }: Sentence, sources: readonly Sentence[]) =>
  understood.some((text) => AGREES.test(plain(text).trim())) &&
  sources.some(
    (other) =>
      other.number < number &&
      other.number >= number - 2 &&
      other.speaker?.id !== speaker?.id &&
      other.understood.some((text) => ADDRESSES.test(text))
  )

/** "Anna should …", 小王去… */
const isToldTo = (name: string, sources: readonly Sentence[]) =>
  sources.some(({ understood }) =>
    understood.some((text) => acts(comparable(plain(text)), namePattern([comparable(name)])))
  )

/**
 * Whether the sources say who does a task. One person who speaks alone is clear. As soon as another person speaks, is
 * addressed or is named, somebody has to take it on, agree to it or be named for it, and nobody else may do the same.
 * `name` is somebody who is not among the speakers.
 */
export function isOwnerClear(
  { owners, name }: { owners: readonly MeetingSpeaker[]; name?: string },
  sources: readonly Sentence[],
  speakers: readonly MeetingSpeaker[]
): boolean {
  const isOwner = (speaker: MeetingSpeaker | undefined) => owners.some(({ id }) => id === speaker?.id)
  const others = speakers.filter((speaker) => !isOwner(speaker) && speaker.name && speaker.name !== name)
  const isAlone =
    !name &&
    new Set(sources.map(({ speaker }) => speaker?.id)).size === 1 &&
    isOwner(sources[0].speaker) &&
    !sources.some(({ understood }) => understood.some((text) => ADDRESSES.test(text))) &&
    !others.some((other) => isNamed(other.name!, sources))
  if (isAlone) return true

  const isSaid =
    (!name || isToldTo(name, sources)) &&
    owners.every(
      (owner) =>
        sources.some(
          (sentence) => sentence.speaker?.id === owner.id && (takesItOn(sentence) || agreesToIt(sentence, sources))
        ) ||
        (owner.name !== undefined && isToldTo(owner.name, sources))
    )
  const isSaidOfOthers =
    sources.some(
      (sentence) =>
        !isOwner(sentence.speaker) &&
        // Somebody without a name who agrees can be the one who was named.
        (takesItOn(sentence) || ((!name || sentence.speaker?.name) && agreesToIt(sentence, sources)))
    ) || others.some((other) => isToldTo(other.name!, sources))
  return isSaid && !isSaidOfOthers
}
