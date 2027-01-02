import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { useTopicMenuActions } from '@renderer/components/chat/actions/useTopicMenuActions'
import { commandService } from '@renderer/services/command'
import type { Topic } from '@renderer/types/topic'

import { resolveTopicCommand, resolveTopicMenuActions, type TopicActionContext } from '../topicContextMenuActions'

const t = ((key: string) => key) as TopicActionContext['t']

const exportMenuOptions: TopicActionContext['exportMenuOptions'] = {
  docx: true,
  image: true,
  joplin: true,
  markdown: true,
  markdown_reason: true,
  notion: true,
  obsidian: true,
  plain_text: true,
  siyuan: true,
  yuque: true
}

const topic: Topic = {
  id: 'topic-a',
  assistantId: 'assistant-a',
  name: 'Topic A',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  messages: [],
  pinned: false,
  isNameManuallyEdited: false
}

function createTopicActionFixture(overrides: Partial<TopicActionContext> = {}): TopicActionContext {
  return {
    assistantMoveTargets: [],
    exportMenuOptions,
    isArchiveBlocked: false,
    isRenaming: false,
    t,
    topic,
    topicsLength: 2,
    ...overrides
  }
}

describe('topic context menu actions', () => {
  it('keeps recoverable archive separate from permanent deletion', async () => {
    const dispatch = vi.fn()
    const { result, rerender } = renderHook(
      (canDeletePermanently: boolean) =>
        useTopicMenuActions(
          {
            ...createTopicActionFixture({
              canDeletePermanently,
              deleteShortcut: 'Delete',
              permanentDeleteShortcut: '⌥⌫'
            }),
            notesPath: '/notes'
          },
          dispatch
        ),
      { initialProps: false }
    )
    const archive = result.current.getMenuActions().find((item) => item.id === 'topic.delete')!
    expect(archive).toMatchObject({ label: 'common.archive', danger: false, shortcut: 'Delete', confirm: undefined })
    expect(result.current.getMenuActions().some((item) => item.id === 'topic.delete-permanently')).toBe(false)
    await commandService.execute(archive.commandId!, result.current.target, archive.id)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('topic.delete', undefined)
    rerender(true)
    const permanent = result.current.getMenuActions().find((item) => item.id === 'topic.delete-permanently')!
    expect(permanent).toMatchObject({
      label: 'common.delete_permanently',
      danger: true,
      shortcut: '⌥⌫',
      availability: { visible: true, enabled: true }
    })
    await commandService.execute(permanent.commandId!, result.current.target, permanent.id)
    expect(dispatch).toHaveBeenLastCalledWith('topic.delete-permanently', undefined)
    rerender(false)
    await commandService.execute(permanent.commandId!, result.current.target, permanent.id)
    expect(dispatch).toHaveBeenCalledTimes(2)
  })
  it('blocks permanent deletion for pinned topics and both operations during generation', () => {
    const pinned = createTopicActionFixture({ canDeletePermanently: true, topic: { ...topic, pinned: true } })
    expect(resolveTopicMenuActions(pinned).some((item) => item.id === 'topic.delete')).toBe(false)
    expect(resolveTopicCommand(pinned, 'topic.delete')).toBeUndefined()
    expect(resolveTopicMenuActions(pinned).some((item) => item.id === 'topic.delete-permanently')).toBe(false)
    expect(resolveTopicCommand(pinned, 'topic.delete-permanently')).toBeUndefined()
    const blocked = createTopicActionFixture({ canDeletePermanently: true, isArchiveBlocked: true })
    for (const id of ['topic.delete', 'topic.delete-permanently']) {
      expect(resolveTopicMenuActions(blocked).find((item) => item.id === id)?.availability).toEqual({
        visible: true,
        enabled: false,
        reason: 'recycle_bin.move.blocked_generation'
      })
      expect(resolveTopicCommand(blocked, id)).toBeUndefined()
    }
  })
  it.each([undefined, ''])('hides the Archive hint when the shortcut is absent or disabled (%s)', (deleteShortcut) => {
    const action = resolveTopicMenuActions(createTopicActionFixture({ deleteShortcut })).find(
      (action) => action.id === 'topic.delete'
    )
    expect(action?.label).toBe('common.archive')
    expect(action?.shortcut ?? '').toBe('')
  })

  it('keeps Save to Notes independent from export and copy preferences', () => {
    const actions = resolveTopicMenuActions(
      createTopicActionFixture({
        exportMenuOptions: {
          ...exportMenuOptions,
          image: false,
          plain_text: false
        }
      })
    )

    const exportAction = actions.find((action) => action.id === 'topic.export')
    expect(exportAction?.children.map((action) => [action.id, action.group])).toContainEqual([
      'topic.save-notes',
      'internal'
    ])
    expect(exportAction?.children.map((action) => [action.id, action.group])).toContainEqual([
      'topic.save-knowledge',
      'internal'
    ])
    expect(exportAction?.children.map((action) => action.id)).not.toContain('topic.export.image')

    const copyAction = actions.find((action) => action.id === 'topic.copy')
    expect(copyAction?.children.map((action) => action.id)).toEqual(['topic.copy.markdown'])
  })

  it('keeps ordinary pinning independent from sidebar shortcuts', () => {
    const state = createTopicActionFixture({ canToggleSidebar: true, sidebarPinned: true })
    const actions = resolveTopicMenuActions(state)
    const pinMenu = actions.find((item) => item.id === 'topic.pin-menu')
    expect(pinMenu?.children.find((item) => item.id === 'topic.pin')?.label).toBe('chat.topics.pin')
    expect(pinMenu?.children.find((item) => item.id === 'topic.toggle-sidebar')?.label).toBe(
      'launchpad.unpin_from_sidebar'
    )
    expect(resolveTopicCommand(state, 'topic.toggle-sidebar')?.command).toBe('topic.toggle-sidebar')
  })

  it('groups topic actions cleanly and places clear-messages in the danger section', () => {
    const actions = resolveTopicMenuActions(
      createTopicActionFixture({
        canToggleSidebar: true,
        canMoveToCustomGroup: true,
        customGroupTargets: [{ id: 'g-1', name: 'Group 1' }],
        canOpenInNewTab: true,
        canOpenInNewWindow: true
      })
    )
    expect(actions.map((item) => [item.id, item.group])).toEqual([
      ['topic.rename-menu', 'edit'],
      ['topic.pin-menu', 'organize'],
      ['topic.move-to-group', 'organize'],
      ['topic.open', 'share'],
      ['topic.export', 'share'],
      ['topic.copy', 'share'],
      ['topic.clear-messages', 'danger'],
      ['topic.delete', 'danger']
    ])

    const singleOpen = resolveTopicMenuActions(
      createTopicActionFixture({
        canOpenInNewTab: false,
        canOpenInNewWindow: true
      })
    )
    expect(singleOpen.find((item) => item.id === 'topic.open-in-new-window')?.group).toBe('share')
    expect(singleOpen.some((item) => item.id === 'topic.open')).toBe(false)
  })
  it('uses the captured destination and rejects stale and current assistants', async () => {
    const dispatch = vi.fn()
    const { result, rerender } = renderHook(
      (assistantId: string) =>
        useTopicMenuActions(
          {
            ...createTopicActionFixture({
              canMoveToAssistant: true,
              assistantMoveTargets: [{ id: assistantId, name: 'Destination' }]
            }),
            notesPath: '/notes'
          },
          dispatch
        ),
      { initialProps: 'assistant-b' }
    )
    const choice = () =>
      result.current.getMenuActions().find((item) => item.id === 'topic.move-to-assistant')!.children[0]
    const original = choice()
    const run = (id: string) => commandService.execute('topic.move-to-assistant', result.current.target, id)
    await run(original.id)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('topic.move-to-assistant', 'assistant-b')
    rerender('assistant-c')
    await run(original.id)
    rerender('assistant-a')
    await run(choice().id)
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
})

it('hides sidebar shortcuts when the sidebar is unavailable without hiding local pin actions', () => {
  const context = createTopicActionFixture({ canToggleSidebar: false })
  const actions = resolveTopicMenuActions(context)
  expect(actions.some((action) => action.id === 'topic.pin')).toBe(true)
  expect(actions.some((action) => action.id === 'topic.pin-menu')).toBe(false)
  const availableActions = resolveTopicMenuActions({ ...context, canToggleSidebar: true })
  const pinMenu = availableActions.find((action) => action.id === 'topic.pin-menu')
  expect(pinMenu?.children.map((action) => action.id)).toEqual(['topic.pin', 'topic.toggle-sidebar'])
})
