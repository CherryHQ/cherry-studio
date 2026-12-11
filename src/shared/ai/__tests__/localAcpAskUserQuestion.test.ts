import { describe, expect, it } from 'vitest'

import { extractExternalToolAskUserQuestion, isAskUserQuestionExternalToolName } from '../externalTool'

describe('isAskUserQuestionExternalToolName', () => {
  it.each([
    'AskUserQuestion',
    'ACP: AskUserQuestion',
    'acp: ask_user_question',
    'builtin_AskUserQuestion',
    'mcp__cherry__ask_user_question',
    'ask_user',
    'ask-question',
    'question'
  ])('matches %s', (name) => {
    expect(isAskUserQuestionExternalToolName(name)).toBe(true)
  })

  it.each([undefined, '', 'Read file', 'ACP: Edit', 'mcp__tools__search_question', 'bash'])(
    'does not match %s',
    (name) => {
      expect(isAskUserQuestionExternalToolName(name)).toBe(false)
    }
  )
})

describe('extractExternalToolAskUserQuestion', () => {
  it('normalizes standard and missing-header / snake_case question payloads', () => {
    const result = extractExternalToolAskUserQuestion({
      name: 'ask_user_question',
      title: 'Ask User',
      status: 'in_progress',
      rawInput: {
        questions: [
          {
            id: 'db',
            question: 'Which database should we use?',
            header: 'Database',
            multiSelect: false,
            options: [
              { id: 'pg', label: 'Postgres', description: null },
              { name: 'SQLite', preview: 'Local file' }
            ]
          },
          {
            question: 'Which environments?',
            multi_select: true,
            options: ['Staging', 'Production']
          }
        ]
      }
    })

    expect(result).toEqual({
      input: {
        questions: [
          {
            id: 'db',
            question: 'Which database should we use?',
            header: 'Database',
            multiSelect: false,
            options: [
              { id: 'pg', label: 'Postgres' },
              { label: 'SQLite', preview: 'Local file' }
            ]
          },
          {
            question: 'Which environments?',
            header: 'Which environments?',
            multiSelect: true,
            options: [{ label: 'Staging' }, { label: 'Production' }]
          }
        ]
      }
    })
  })

  it('extracts answers from rawOutput objects, JSON strings, quoted pairs, and single-question text', () => {
    const baseTool = {
      name: 'AskUserQuestion',
      title: 'AskUserQuestion',
      status: 'completed' as const,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Pick a framework',
            header: 'Framework',
            options: [{ label: 'React' }, { label: 'Vue' }]
          },
          {
            question: 'Any extras?',
            header: 'Extras',
            options: [{ label: 'None' }, { label: 'Router' }]
          }
        ]
      }
    }

    expect(
      extractExternalToolAskUserQuestion({
        ...baseTool,
        rawOutput: { answers: { 'Pick a framework': ['React', 'Router'], 'Any extras?': 'None' } }
      })?.output?.answers
    ).toEqual({
      q1: 'React, Router',
      'Any extras?': 'None'
    })

    expect(
      extractExternalToolAskUserQuestion({
        ...baseTool,
        rawOutput: JSON.stringify({ answers: { q1: 'Vue', 'Any extras?': 'Router' } })
      })?.output?.answers
    ).toEqual({
      q1: 'Vue',
      'Any extras?': 'Router'
    })

    expect(
      extractExternalToolAskUserQuestion({
        ...baseTool,
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'User has answered your questions: "Pick a framework"="React", "Any extras?"="Router".'
            }
          }
        ]
      })?.output?.answers
    ).toEqual({
      q1: 'React',
      'Any extras?': 'Router'
    })

    const singleQuestion = {
      title: 'ACP tool',
      status: 'completed' as const,
      rawInput: {
        questions: [{ question: 'Target region?', options: [{ label: 'us-east' }, { label: 'eu-west' }] }]
      },
      content: [{ type: 'text', text: 'us-east' }]
    }
    expect(extractExternalToolAskUserQuestion(singleQuestion)?.output?.answers).toEqual({
      'Target region?': 'us-east'
    })
  })

  it('does not invent answers when status is failed', () => {
    const result = extractExternalToolAskUserQuestion({
      name: 'AskUserQuestion',
      title: 'AskUserQuestion',
      status: 'failed',
      rawInput: {
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }]
      },
      rawOutput: 'User cancelled'
    })

    expect(result).toEqual({
      input: {
        questions: [
          {
            question: 'Continue?',
            header: 'Continue?',
            options: [{ label: 'Yes' }, { label: 'No' }],
            multiSelect: false
          }
        ]
      }
    })
  })

  it('ignores unrelated tools and non-question payloads without options', () => {
    expect(
      extractExternalToolAskUserQuestion({
        name: 'read_file',
        title: 'Read file',
        rawInput: { path: '/tmp/a.ts' }
      })
    ).toBeUndefined()

    expect(
      extractExternalToolAskUserQuestion({
        name: 'quiz_generator',
        title: 'Generate quiz',
        rawInput: { questions: [{ question: 'What is 2+2?' }] }
      })
    ).toBeUndefined()
  })
})
