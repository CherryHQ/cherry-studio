import { describe, expect, it } from 'vitest'

import { keepsDate, unsaidValues } from '../spokenValues'

describe('unsaidValues', () => {
  it.each([
    ['预算是 3000 元', 'zh-CN', '预算三千块'],
    ['预算是 3500 元', 'zh-CN', '预算三千五'],
    ['预算是 150 万', 'zh-CN', 'a budget of 1.5 million'],
    ['A budget of 1.5 million', 'en-US', '预算一点五百万'],
    ['A budget of 150 million', 'en-US', '一点五亿'],
    ['12k users', 'en-US', '一万二'],
    ['3.05%', 'en-US', '百分之三点零五'],
    ['Sunday', 'en-US', '星期天'],
    ['日曜日', 'ja-JP', '周日'],
    ['last Friday', 'en-US', '上周五'],
    ['50,000 yuan', 'en-US', '5万'],
    ['300 到 400 人', 'zh-CN', '三四百人'],
    ['120 people', 'en-US', 'one hundred and twenty people'],
    ['1.500 Euro', 'de-DE', 'fifteen hundred euros'],
    ['1.234,50', 'de-DE', '一千二百三十四点五'],
    ['12 個', 'zh-TW', 'a dozen'],
    ['增长 20%', 'zh-CN', 'twenty percent more'],
    ['15:00', 'en-US', '下午三点'],
    ['3:30 pm', 'en-US', '三点半'],
    ['10:15', 'en-US', '十点一刻'],
    ['March 15', 'en-US', '三月十五号'],
    ['2027年3月15日', 'zh-CN', 'on March fifteenth, twenty twenty-seven'],
    ['Friday', 'en-US', '周五之前'],
    ['金曜日まで', 'ja-JP', 'by Friday'],
    ['Am Freitag', 'de-DE', '礼拜五'],
    ['下周五', 'zh-CN', 'by next Friday'],
    ['the day after tomorrow', 'en-US', '后天'],
    ['明年', 'zh-CN', 'next year'],
    ['3/14', 'en-US', '三月十四号'],
    ['2027-03-14', 'zh-CN', 'March 14, 2027'],
    ['3 月 14 日', 'zh-CN', 'on 3/14'],
    ['3월 14일', 'ko-KR', '三月十四号'],
    ['10:00', 'en-US', '周三十点'],
    ['3 times a week', 'en-US', '每周三次'],
    ['每周三次', 'zh-CN', 'three times a week'],
    ['30 hours a week', 'en-US', '一周三十个小时']
  ])('finds "%s" (%s) in "%s"', (statement, language, said) => {
    expect(unsaidValues(statement, language, [said])).toEqual([])
  })

  it.each([
    ['A budget of 300', 'en-US', '预算三千块', ['300']],
    ['增长 25%', 'zh-CN', 'twenty percent more', ['25']],
    ['fifteen people', 'en-US', 'some people', ['fifteen']],
    ['3 people', 'en-US', 'some people', ['3']],
    ['March 16', 'en-US', '三月十五号', ['16']],
    ['in May', 'en-US', 'in spring', ['May']],
    ['16:00', 'en-US', '下午三点', ['16:00']],
    ['Am Montag', 'de-DE', '周五', ['Montag']],
    ['next Friday', 'en-US', '周五', ['next Friday']],
    ['tomorrow', 'en-US', '后天', ['tomorrow']],
    ['明年', 'zh-CN', 'this year', ['明年']],
    ['5 stands', 'en-US', '周五之前订三个', ['5']],
    ['2 封信', 'zh-CN', '下周二之前寄出去', ['2']],
    ['June 6', 'en-US', '六月二号', ['6']],
    ['6 rooms', 'en-US', 'on June 2', ['6']],
    ['6 月 14 日', 'zh-CN', '三月十四号，星期六', ['6 月']],
    ['45:00', 'en-US', '九点', ['45', '00']]
  ])('does not find "%s" (%s) in "%s"', (statement, language, said, unsaid) => {
    expect(unsaidValues(statement, language, [said])).toEqual(unsaid)
  })

  it.each([
    ['one of them may come first', 'en-US'],
    ['我们十分满意，万一不行再统一处理', 'zh-CN'],
    ['今天没有结果', 'zh-CN']
  ])('takes no phrase for a number or a date: "%s"', (statement, language) => {
    expect(unsaidValues(statement, language, ['x'])).toEqual([])
  })
})

describe('keepsDate', () => {
  it.each([
    ['within a week', 'en-US', '一周内'],
    ['the 14th', 'en-US', '三月十四号'],
    ['Friday', 'en-US', '明天，周五'],
    ['来週の金曜日まで', 'ja-JP', '下周五之前'],
    ['bis nächsten Freitag', 'de-DE', '下周五之前'],
    ['月底之前', 'zh-CN', 'by the end of the month']
  ])('takes "%s" (%s) for "%s"', (date, language, quote) => {
    expect(keepsDate(date, language, quote)).toBe(true)
  })

  it.each([
    ['Monday', 'en-US', '下周一'],
    ['by next week', 'en-US', 'by next Tuesday'],
    ['下周之前', 'zh-CN', 'by next Tuesday'],
    ['来週まで', 'ja-JP', '下周二之前'],
    ['next week', 'en-US', '下下周'],
    ['the 10th', 'en-US', '下个月十号'],
    ['月底之前', 'zh-CN', 'by the end of June']
  ])('does not take "%s" (%s) for "%s"', (date, language, quote) => {
    expect(keepsDate(date, language, quote)).toBe(false)
  })
})
