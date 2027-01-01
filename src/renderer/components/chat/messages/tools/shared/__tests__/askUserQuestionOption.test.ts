import { describe, expect, it } from 'vitest'

import { matchAskUserQuestionAnswerOptions, parseAskUserQuestionOptionLabel } from '../askUserQuestionOption'

describe('parseAskUserQuestionOptionLabel', () => {
  it.each([
    [
      '(Recommended) 创建父 Issue + 全部 9 个新建 Sub-issue，并挂载 4 个已有 Issue (#30652/#25274/#26918/#24215)',
      '创建父 Issue + 全部 9 个新建 Sub-issue，并挂载 4 个已有 Issue (#30652/#25274/#26918/#24215)'
    ],
    ['(recommended) Use PostgreSQL', 'Use PostgreSQL'],
    ['[Recommended] Fast mode', 'Fast mode'],
    ['(Recommended): Keep existing schema', 'Keep existing schema'],
    ['(Recommended) - Keep existing schema', 'Keep existing schema'],
    ['(Recommended) -v verbose', '-v verbose'],
    ['（推荐）全部创建', '全部创建'],
    ['【推荐】仅创建 P0/P1', '仅创建 P0/P1'],
    ['Use PostgreSQL (Recommended)', 'Use PostgreSQL'],
    ['Use PostgreSQL(Recommended)', 'Use PostgreSQL'],
    ['Use PostgreSQL - (Recommended)', 'Use PostgreSQL'],
    ['就用宋汐+沈时晞（推荐）', '就用宋汐+沈时晞'],
    ['默认方案 (推荐)', '默认方案'],
    ['預設方案（推薦）', '預設方案'],
    ['標準プラン（推奨）', '標準プラン'],
    ['標準プラン（おすすめ）', '標準プラン'],
    ['기본 옵션 (추천)', '기본 옵션'],
    ['(Recommended) Option A (推荐)', 'Option A']
  ])('extracts recommended marker from %s', (input, expected) => {
    expect(parseAskUserQuestionOptionLabel(input)).toEqual({
      label: expected,
      recommended: true
    })
  })

  it.each([
    'Plain option',
    'Use recommended defaults',
    'Option A (Not recommended)',
    'Option A (不推荐)',
    'Option A (Recommended for production)',
    '(Recommended)',
    '(Recommended) (推荐)'
  ])('does not strip non-marker or marker-only label %s', (input) => {
    expect(parseAskUserQuestionOptionLabel(input)).toEqual({
      label: input,
      recommended: false
    })
  })

  it('honors an explicit recommended flag without altering plain labels', () => {
    expect(parseAskUserQuestionOptionLabel('PostgreSQL', true)).toEqual({
      label: 'PostgreSQL',
      recommended: true
    })
    expect(parseAskUserQuestionOptionLabel('(Recommended) PostgreSQL', true)).toEqual({
      label: 'PostgreSQL',
      recommended: true
    })
    expect(parseAskUserQuestionOptionLabel('(Recommended)', true)).toEqual({
      label: '(Recommended)',
      recommended: true
    })
  })
})

describe('matchAskUserQuestionAnswerOptions', () => {
  it('matches exact single options and multi-select options even when labels contain commas', () => {
    const options = [{ label: '(Recommended) A, B' }, { label: 'A' }, { label: 'C (推荐)' }]

    expect(matchAskUserQuestionAnswerOptions('(Recommended) A, B', options)).toEqual([options[0]])
    expect(matchAskUserQuestionAnswerOptions('(Recommended) A, B, C (推荐)', options)).toEqual([options[0], options[2]])
    expect(matchAskUserQuestionAnswerOptions('Custom (Recommended) note', options)).toBeUndefined()
  })
})
