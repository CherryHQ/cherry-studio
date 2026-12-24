import { describe, expect, it } from 'vitest'

import { deriveCherryIpStateFromMessage } from '@renderer/components/Avatar/deriveCherryIpState'
import type { CherryMessagePart } from '@shared/data/types/message'

const part = (raw: Record<string, unknown>) => raw as unknown as CherryMessagePart

describe('deriveCherryIpStateFromMessage', () => {
  it('returns error on error status or error parts', () => {
    expect(deriveCherryIpStateFromMessage('error', [])).toBe('error')
    expect(deriveCherryIpStateFromMessage('pending', [part({ type: 'data-error', data: {} })], false, true)).toBe(
      'error'
    )
    expect(
      deriveCherryIpStateFromMessage('pending', [part({ type: 'tool-bash', state: 'output-error' })], false, true)
    ).toBe('error')
  })

  it('returns paused on paused status or approval/permission/question waits', () => {
    expect(deriveCherryIpStateFromMessage('paused', [])).toBe('paused')
    expect(
      deriveCherryIpStateFromMessage('pending', [part({ type: 'tool-bash', state: 'approval-requested' })], false, true)
    ).toBe('paused')
    expect(
      deriveCherryIpStateFromMessage('pending', [part({ type: 'data-permission-request', data: {} })], false, true)
    ).toBe('paused')
    expect(
      deriveCherryIpStateFromMessage('pending', [part({ type: 'data-ask-user-question', data: {} })], false, true)
    ).toBe('paused')
  })

  it('returns searching when a search/read/grep/web/knowledge tool is actively running', () => {
    for (const toolType of [
      'tool-web_search',
      'tool-grep_files',
      'tool-read_file',
      'tool-knowledge_query',
      'tool-fetch_url',
      'tool-glob_files',
      'tool-list_dir'
    ]) {
      expect(
        deriveCherryIpStateFromMessage('pending', [part({ type: toolType, state: 'input-available' })], false, true)
      ).toBe('searching')
    }
    expect(
      deriveCherryIpStateFromMessage('pending', [part({ type: 'tool-web_search', state: 'input-streaming' })])
    ).toBe('searching')
  })

  it('returns running when a non-search tool is executing', () => {
    expect(
      deriveCherryIpStateFromMessage('pending', [part({ type: 'tool-bash', state: 'input-available' })], false, true)
    ).toBe('running')
    expect(
      deriveCherryIpStateFromMessage(
        'pending',
        [part({ type: 'dynamic-tool', toolName: 'edit_file', state: 'input-streaming' })],
        false,
        true
      )
    ).toBe('running')
  })

  it('distinguishes thinking vs running while streaming reasoning and text', () => {
    // Active reasoning -> thinking
    expect(
      deriveCherryIpStateFromMessage(
        'pending',
        [part({ type: 'reasoning', text: 'Let me think...', state: 'streaming' })],
        false,
        true
      )
    ).toBe('thinking')

    // Streaming text -> running
    expect(
      deriveCherryIpStateFromMessage(
        'pending',
        [part({ type: 'text', text: 'Hello', state: 'streaming' })],
        false,
        true
      )
    ).toBe('running')

    // Empty parts while processing -> thinking
    expect(deriveCherryIpStateFromMessage('pending', [], false, true)).toBe('thinking')
    expect(deriveCherryIpStateFromMessage(undefined, [], false, true)).toBe('thinking')
  })

  it('returns success during justCompleted window and idle once settled', () => {
    const doneText = [part({ type: 'text', text: 'All done!', state: 'done' })]
    expect(deriveCherryIpStateFromMessage('success', doneText, true, false)).toBe('success')
    expect(deriveCherryIpStateFromMessage('success', doneText, false, false)).toBe('idle')
    expect(deriveCherryIpStateFromMessage(undefined, doneText, false, false)).toBe('idle')
  })

  it('keeps terminal statuses authoritative over stale active flags', () => {
    const runningTool = [part({ type: 'tool-bash', state: 'input-available' })]
    expect(deriveCherryIpStateFromMessage('paused', runningTool, false, true)).toBe('paused')
    expect(deriveCherryIpStateFromMessage('error', runningTool, false, true)).toBe('error')
    expect(deriveCherryIpStateFromMessage('success', runningTool, false, true)).toBe('idle')
    expect(deriveCherryIpStateFromMessage('success', runningTool, true, true)).toBe('success')
  })
})
