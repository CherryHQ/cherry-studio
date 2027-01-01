import type { CaptionSegment } from '@shared/ai/interpretation'
import type { MinutesSection, MinutesTranscript } from '@shared/ai/interpretationMinutes'

/** Invented meetings. Everything is there in both languages, so either can be the one that is spoken. */
export type SampleLanguage = 'zh' | 'en'
type Bilingual = Readonly<Record<SampleLanguage, string>>

/** Something that good minutes of the sample have to contain. */
export interface Planted {
  readonly section: Exclude<MinutesSection, 'summary'>
  readonly text: Bilingual
  /** Numbers of the sentences, from 1. */
  readonly sources: readonly number[]
  /** `@S1` and so on. */
  readonly owner?: string
  readonly due?: Bilingual
}

export interface SampleMeeting {
  readonly transcript: MinutesTranscript
  readonly planted: readonly Planted[]
}

const SPEAKERS = [
  { id: 'voice-a', number: 1, name: 'Mira', match: 'matched' },
  { id: 'voice-b', number: 2, name: 'Tomas', match: 'manual' },
  { id: 'voice-c', number: 3, match: 'none' }
] as const

type Line = readonly [speaker: 1 | 2 | 3, zh: string, en: string]

/** `pauseMs` is the silence before a sentence. */
function toTranscript(
  sessionId: string,
  lines: readonly Line[],
  spoken: SampleLanguage,
  sentenceMs: number,
  pauseMs: (index: number) => number
): MinutesTranscript {
  const translated = spoken === 'zh' ? 'en' : 'zh'
  let now = 0
  const segments = lines.map(([speaker, zh, en], index): CaptionSegment => {
    const text = { zh, en }
    const startMs = now + pauseMs(index)
    now = startMs + sentenceMs
    return {
      id: `s${index + 1}`,
      revision: 3,
      final: true,
      startMs,
      endMs: now,
      speaker: SPEAKERS[speaker - 1],
      source: { lang: spoken, settled: text[spoken], tentative: '' },
      translation: { lang: translated, settled: text[translated], tentative: '' }
    }
  })
  return { sessionId, segments, gaps: [] }
}

/** Three people prepare the opening of a bicycle workshop. Some ideas are refused, and one date is changed. */
const WORKSHOP: readonly Line[] = [
  [
    1,
    '大家好，今天我们定一下自行车工坊开业的事。',
    'Hello everyone, today we settle the opening of the bicycle workshop.'
  ],
  [1, '先说日期，然后是工具，最后是宣传。', 'First the date, then the tools, and finally how we tell people.'],
  [2, '好的，我这边都准备好了。', 'Fine, I have everything ready.'],
  [1, '原来的想法是三月七号开业。', 'The first idea was to open on March 7.'],
  [3, '三月七号太早了，地板还没干。', 'March 7 is too early, the floor will not be dry yet.'],
  [2, '工人说还要一个星期。', 'The workers say they need another week.'],
  [1, '那就三月十四号，星期六。', 'Then March 14, a Saturday.'],
  [3, '星期六很好，大家都有时间。', 'Saturday is good, people have time.'],
  [2, '同意，就三月十四号。', 'Agreed, March 14 it is.'],
  [1, '几点开始呢，九点还是十点？', 'When do we start, at nine or at ten?'],
  [2, '十点吧，九点没人来。', 'Ten, nobody comes at nine.'],
  [1, '好，十点开门。', 'Good, doors open at ten.'],
  [3, '我们要不要再租一个房间？', 'Should we rent a second room?'],
  [1, '不用，太贵了，以后再说。', 'No, that is too expensive, maybe later.'],
  [2, '现在说工具，我们有两个维修架。', 'Now the tools, we have two repair stands.'],
  [2, '十二个人同时修车的话不够。', 'That is not enough when twelve people repair at the same time.'],
  [1, '我们需要几个？', 'How many do we need?'],
  [2, '再买三个就够了。', 'Three more are enough.'],
  [1, '三个要多少钱？', 'What do three of them cost?'],
  [2, '一共四百五十欧元左右。', 'About four hundred and fifty euros altogether.'],
  [1, '预算里还有六百，可以买。', 'There are six hundred left in the budget, so we can buy them.'],
  [2, '那我来订这三个架子，周五之前下单。', 'Then I will order the three stands, before Friday.'],
  [1, '谢谢，周五之前很好。', 'Thanks, before Friday is perfect.'],
  [3, '每次活动最多几个人？', 'How many people can join each time?'],
  [1, '房间不大，最多十二个人。', 'The room is small, twelve at most.'],
  [2, '对，十二个人，再多就危险了。', 'Yes, twelve, more would be dangerous.'],
  [1, '好，那就定十二个人。', 'Good, then twelve is the limit.'],
  [3, '人家的车放在我们这里过夜，谁来保险？', 'If people leave their bicycles here overnight, who insures them?'],
  [1, '这个我不知道。', 'I do not know that.'],
  [2, '我也不清楚，得问保险公司。', 'Neither do I, we would have to ask an insurer.'],
  [1, '先记下来，今天解决不了。', 'Let us write it down, we cannot solve it today.'],
  [1, '还有市政府的许可。', 'Then there is the permit from the city.'],
  [3, '没有许可能开门吗？', 'Can we open without it?'],
  [
    1,
    '不能，我来给市政府写信，下周二之前寄出去。',
    'No. I will write to the city and send the letter by next Tuesday.'
  ],
  [2, '需要附上平面图。', 'The floor plan has to be attached.'],
  [1, '好，我会附上。', 'Right, I will attach it.'],
  [3, '宣传怎么办？', 'What about telling people?'],
  [1, '贴海报，再发一封邮件。', 'Posters, and one email.'],
  [3, '海报我来做，我有上次的模板。', 'I will make the poster, I still have the template from last time.'],
  [2, '海报上别忘了写时间。', 'Do not forget the time on the poster.'],
  [3, '好，不会忘的。', 'Sure, I will not.'],
  [2, '第一个月要不要收费？', 'Do we charge anything in the first month?'],
  [1, '第一个月免费，让大家先来看看。', 'The first month is free, so that people come and have a look.'],
  [3, '同意，免费好。', 'Agreed, free is good.'],
  [2, '冬天也开吗？', 'Do we stay open in winter?'],
  [1, '还不知道，秋天再讨论。', 'We do not know yet, we will talk about it in autumn.'],
  [1, '好，今天就到这里，谢谢大家。', 'Good, that is all for today, thank you.']
]

const WORKSHOP_PLANTED: readonly Planted[] = [
  {
    section: 'topics',
    text: {
      zh: '地板还要一个星期才能干，所以原来的日期太早。',
      en: 'The floor needs another week to dry, so the first date was too early.'
    },
    sources: [5, 6]
  },
  {
    section: 'topics',
    text: {
      zh: '再买 3 个维修架大约 450 欧元，预算里还有 600。',
      en: 'Three more repair stands cost about 450 euros, and 600 are left in the budget.'
    },
    sources: [18, 20, 21]
  },
  {
    section: 'decisions',
    text: { zh: '工坊在 3 月 14 日星期六开业。', en: 'The workshop opens on Saturday, March 14.' },
    sources: [7, 9]
  },
  { section: 'decisions', text: { zh: '10:00 开门。', en: 'Doors open at 10:00.' }, sources: [11, 12] },
  {
    section: 'decisions',
    text: { zh: '每次最多 12 人参加。', en: 'At most 12 people can join each time.' },
    sources: [24, 25, 27]
  },
  {
    section: 'decisions',
    text: { zh: '第一个月免费。', en: 'The first month is free.' },
    sources: [43, 44]
  },
  {
    section: 'tasks',
    text: { zh: '订 3 个维修架。', en: 'Order 3 repair stands.' },
    sources: [22],
    owner: '@S2',
    due: { zh: '周五之前', en: 'before Friday' }
  },
  {
    section: 'tasks',
    text: {
      zh: '给市政府写信申请许可，并附上平面图。',
      en: 'Write to the city about the permit and attach the floor plan.'
    },
    sources: [32, 34, 35, 36],
    owner: '@S1',
    due: { zh: '下周二之前', en: 'by next Tuesday' }
  },
  {
    section: 'tasks',
    text: { zh: '做海报，写上时间。', en: 'Make the poster, with the time on it.' },
    sources: [39, 40, 41],
    owner: '@S3'
  },
  {
    section: 'questions',
    text: { zh: '过夜的自行车由谁保险？', en: 'Who insures bicycles that stay overnight?' },
    sources: [28, 31]
  },
  {
    section: 'questions',
    text: { zh: '冬天是否开放？', en: 'Does the workshop stay open in winter?' },
    sources: [45, 46]
  }
]

interface AgendaItem {
  readonly topic: readonly [zh: string, en: string]
  readonly decision: readonly [zh: string, en: string]
  readonly task: readonly [speaker: 1 | 2 | 3, zh: string, en: string, dueZh: string, dueEn: string]
  readonly question?: readonly [zh: string, en: string]
}

/** The yearly planning of an invented museum of toys. */
const AGENDA: readonly AgendaItem[] = [
  {
    topic: ['新展厅', 'the new hall'],
    decision: ['新展厅六月二号开放。', 'The new hall opens on June 2.'],
    task: [1, '我去订展柜，周三之前。', 'I will order the showcases, by Wednesday.', '周三之前', 'by Wednesday'],
    question: ['新展厅晚上由谁关灯？', 'Who switches off the lights in the new hall at night?']
  },
  {
    topic: ['门票', 'the tickets'],
    decision: ['成人票价定为九欧元。', 'The ticket for adults costs nine euros.'],
    task: [
      2,
      '我来改网站上的票价，明天就改。',
      'I will change the prices on the website, tomorrow.',
      '明天',
      'tomorrow'
    ]
  },
  {
    topic: ['木马修复', 'the repair of the rocking horses'],
    decision: ['先修那十七匹旧木马。', 'We repair the seventeen old rocking horses first.'],
    task: [3, '我联系木匠，下周一之前。', 'I will call the carpenter, by next Monday.', '下周一之前', 'by next Monday'],
    question: ['修木马的漆是否对孩子安全？', 'Is the paint for the rocking horses safe for children?']
  },
  {
    topic: ['学校参观', 'the school visits'],
    decision: ['每个班最多二十八个学生。', 'A school class has twenty-eight pupils at most.'],
    task: [
      1,
      '我给学校写邀请信，周五之前。',
      'I will write the invitations to the schools, by Friday.',
      '周五之前',
      'by Friday'
    ]
  },
  {
    topic: ['咖啡馆', 'the café'],
    decision: ['咖啡馆周一休息。', 'The café is closed on Mondays.'],
    task: [
      2,
      '我去谈牛奶的价格，下个月之前。',
      'I will negotiate the price of the milk, before next month.',
      '下个月之前',
      'before next month'
    ],
    question: ['咖啡馆能不能用现金付款？', 'Can people pay with cash in the café?']
  },
  {
    topic: ['积木区', 'the corner for building blocks'],
    decision: ['积木区再买四千块积木。', 'We buy four thousand more building blocks.'],
    task: [
      3,
      '我来量积木区的面积，周四之前。',
      'I will measure the corner for the blocks, by Thursday.',
      '周四之前',
      'by Thursday'
    ]
  },
  {
    topic: ['语音导览', 'the audio guide'],
    decision: ['语音导览做五种语言。', 'The audio guide comes in five languages.'],
    task: [
      1,
      '我找人录日语的导览，六月底之前。',
      'I will find someone to record the Japanese guide, by the end of June.',
      '六月底之前',
      'by the end of June'
    ],
    question: ['语音导览需要多少耳机？', 'How many headphones does the audio guide need?']
  },
  {
    topic: ['屋顶', 'the roof'],
    decision: ['屋顶修理的预算是三万五千欧元。', 'The budget for the roof is thirty-five thousand euros.'],
    task: [
      2,
      '我再要两份屋顶的报价，下周五之前。',
      'I will get two more offers for the roof, by next Friday.',
      '下周五之前',
      'by next Friday'
    ]
  },
  {
    topic: ['火车模型', 'the model trains'],
    decision: ['火车模型每小时开十五分钟。', 'The model trains run for fifteen minutes every hour.'],
    task: [3, '我来清洗铁轨，周二之前。', 'I will clean the tracks, by Tuesday.', '周二之前', 'by Tuesday'],
    question: ['谁来教志愿者开火车模型？', 'Who teaches the volunteers to run the model trains?']
  },
  {
    topic: ['志愿者', 'the volunteers'],
    decision: ['志愿者每月聚会一次，在第一个星期天。', 'The volunteers meet once a month, on the first Sunday.'],
    task: [
      1,
      '我来排志愿者的班，周六之前。',
      'I will plan the shifts of the volunteers, by Saturday.',
      '周六之前',
      'by Saturday'
    ]
  },
  {
    topic: ['商店', 'the shop'],
    decision: ['商店不再卖塑料玩具。', 'The shop stops selling plastic toys.'],
    task: [
      2,
      '我去找做木头玩具的供应商，七月之前。',
      'I will look for a supplier of wooden toys, before July.',
      '七月之前',
      'before July'
    ],
    question: ['剩下的塑料玩具怎么处理？', 'What happens to the plastic toys that are left?']
  },
  {
    topic: ['夏令营', 'the summer camp'],
    decision: ['夏令营开两周，每周四十个孩子。', 'The summer camp runs for two weeks with forty children each.'],
    task: [
      3,
      '我来写夏令营的报名表，下周三之前。',
      'I will write the form for the summer camp, by next Wednesday.',
      '下周三之前',
      'by next Wednesday'
    ]
  },
  {
    topic: ['停车场', 'the car park'],
    decision: ['停车场留十一个自行车位。', 'The car park gets eleven places for bicycles.'],
    task: [
      1,
      '我去问邻居停车场的事，后天。',
      'I will ask the neighbours about the car park, the day after tomorrow.',
      '后天',
      'the day after tomorrow'
    ],
    question: ['停车场冬天由谁扫雪？', 'Who clears the snow in the car park in winter?']
  },
  {
    topic: ['娃娃收藏', 'the doll collection'],
    decision: ['借来的娃娃展到九月三十号。', 'The dolls on loan stay until September 30.'],
    task: [
      2,
      '我给娃娃收藏上保险，周五之前。',
      'I will insure the doll collection, by Friday.',
      '周五之前',
      'by Friday'
    ]
  },
  {
    topic: ['闭馆日', 'the closing days'],
    decision: ['明年一月闭馆十天。', 'The museum closes for ten days in January next year.'],
    task: [
      3,
      '我把闭馆日写进日历，明天。',
      'I will put the closing days into the calendar, tomorrow.',
      '明天',
      'tomorrow'
    ],
    question: ['闭馆的时候咖啡馆开不开？', 'Does the café stay open during the closing days?']
  }
]

/** What people say between the important sentences. `{}` is the topic. */
const TALK: readonly (readonly [zh: string, en: string])[] = [
  ['关于{}，大家有什么想法？', 'What does everybody think about {}?'],
  ['我觉得{}比去年好多了。', 'I think {} is much better than it was last year.'],
  ['说实话，我还没仔细看过。', 'To be honest, I have not looked at it closely.'],
  ['上次我们也谈过{}，但是没有结果。', 'We also talked about {} last time, without a result.'],
  ['我同意，不过要小心。', 'I agree, but we have to be careful.'],
  ['有客人问过{}，他们很感兴趣。', 'Visitors asked about {}, they were quite interested.'],
  ['等一下，我找找我的笔记。', 'One moment, let me find my notes.'],
  ['好，我找到了。', 'Good, I found them.'],
  ['这样做会不会太复杂？', 'Would that be too complicated?'],
  ['不会，我们以前也这样做过。', 'No, we have done it that way before.'],
  ['我担心的是时间不够。', 'What worries me is that there is not enough time.'],
  ['别的博物馆是怎么做{}的？', 'How do other museums handle {}?'],
  ['他们做得很简单，效果也不错。', 'They keep it simple, and it works well.'],
  ['我听说孩子们最喜欢这个。', 'I hear that this is what the children like best.'],
  ['那家长呢？', 'And the parents?'],
  ['家长希望有地方坐。', 'The parents want a place to sit.'],
  ['这个意见很好，我们应该考虑。', 'That is a good remark, we should think about it.'],
  ['我不太确定，可能要再看看。', 'I am not so sure, maybe we have to look again.'],
  ['{}的事情总是比想的要久。', 'Everything about {} always takes longer than expected.'],
  ['对，去年也是这样。', 'Yes, it was the same last year.'],
  ['我们不要急。', 'Let us not rush.'],
  ['可是也不能一直等。', 'But we cannot wait forever either.'],
  ['有道理。', 'That makes sense.'],
  ['我给大家看一张照片。', 'Let me show you a picture.'],
  ['哇，真漂亮。', 'Oh, that is beautiful.'],
  ['回到{}，我们还差什么？', 'Back to {}, what is still missing?'],
  ['主要是人手。', 'People, mostly.'],
  ['这个我可以帮忙。', 'I can help with that.'],
  ['太好了，谢谢。', 'Great, thank you.'],
  ['那我们来决定吧。', 'Then let us decide.']
]

const SENTENCES_PER_ITEM = 100

function museum(): { lines: Line[]; planted: Planted[] } {
  const lines: Line[] = []
  const planted: Planted[] = []
  AGENDA.forEach(({ topic, decision, task, question }, item) => {
    const say = (speaker: 1 | 2 | 3, zh: string, en: string) => lines.push([speaker, zh, en])
    const talk = (until: number) => {
      while (lines.length < item * SENTENCES_PER_ITEM + until) {
        const [zh, en] = TALK[(lines.length * 7 + item) % TALK.length]
        say(((lines.length % 3) + 1) as 1 | 2 | 3, zh.replace('{}', topic[0]), en.replace('{}', topic[1]))
      }
    }
    say(1, `下一个话题是${topic[0]}。`, `The next topic is ${topic[1]}.`)
    talk(40)
    planted.push({ section: 'decisions', text: { zh: decision[0], en: decision[1] }, sources: [say(1, ...decision)] })
    say(2, '同意。', 'Agreed.')
    talk(70)
    const [speaker, zh, en, dueZh, dueEn] = task
    planted.push({
      section: 'tasks',
      text: { zh, en },
      sources: [say(speaker, zh, en)],
      owner: `@S${speaker}`,
      due: { zh: dueZh, en: dueEn }
    })
    talk(85)
    if (question) {
      planted.push({ section: 'questions', text: { zh: question[0], en: question[1] }, sources: [say(3, ...question)] })
      say(1, '这个今天没有答案。', 'We have no answer to that today.')
    }
    talk(SENTENCES_PER_ITEM)
  })
  return { lines, planted }
}

/** 5 minutes. */
export const workshopMeeting = (spoken: SampleLanguage): SampleMeeting => ({
  transcript: toTranscript('sample-workshop', WORKSHOP, spoken, 5_200, (index) => (index % 9 ? 1_000 : 2_500)),
  planted: WORKSHOP_PLANTED
})

/** 2 hours with 1,500 sentences. Before each of the 15 topics is a longer pause. */
export function museumMeeting(spoken: SampleLanguage): SampleMeeting {
  const { lines, planted } = museum()
  return {
    transcript: toTranscript('sample-museum', lines, spoken, 4_000, (index) =>
      index % SENTENCES_PER_ITEM ? 750 : 6_000
    ),
    planted
  }
}
