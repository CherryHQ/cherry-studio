import { act, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import { toast } from '@renderer/services/toast'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { DataResponse } from '@shared/data/api/types'

import { commandReply, commandRequest, dataReply, emitDataChange } from './personalAssistantTransport'
import { alpha, alphaWork, beta, betaPlan, betaWork, startProjects } from './projectsTestFixture'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@data/DataApiService', async (importActual) => {
  const { installPersonalAssistantTransport } = await import('./personalAssistantTransport')
  installPersonalAssistantTransport()
  return importActual()
})

it('keeps work and plans from a late project response out of the current overview', async () => {
  const lateWork = Promise.withResolvers<DataResponse>()
  const latePlan = Promise.withResolvers<DataResponse>()
  const alphaPlan = { ...betaPlan, workspaceId: alpha.workspaceId, id: 'alpha-plan', instruction: 'Alpha only plan' }
  let workRequestId = ''
  let planRequestId = ''
  const page = await startProjects(`/app/projects?workspaceId=${alpha.workspaceId}&view=overview`, async (req) => {
    if (req.params?.workspaceId !== alpha.workspaceId) return undefined
    if (req.path === '/pa/works') {
      workRequestId = req.id
      return lateWork.promise
    }
    if (req.path === '/pa/schedules') {
      planRequestId = req.id
      return latePlan.promise
    }
    return undefined
  })
  await waitFor(() => expect(workRequestId && planRequestId).toBeTruthy())
  await act(() =>
    page.router.navigate({ to: '/app/projects', search: { workspaceId: beta.workspaceId, view: 'overview' } })
  )
  expect(await screen.findByText(betaPlan.instruction)).toBeVisible()
  await act(async () => {
    lateWork.resolve(dataReply(workRequestId, [alphaWork]))
    latePlan.resolve(dataReply(planRequestId, [alphaPlan]))
    await Promise.all([lateWork.promise, latePlan.promise])
  })
  expect(screen.queryByText(alphaWork.owner)).not.toBeInTheDocument()
  expect(screen.queryByText(alphaPlan.instruction)).not.toBeInTheDocument()
  expect(screen.getByText(betaWork.owner)).toBeVisible()
  expect(screen.getByText(betaPlan.instruction)).toBeVisible()
  expect(page.ensures()).toEqual([])
})

it('keeps same-title work identifiable in its details and retains plan references in the overview', async () => {
  const first = { ...betaWork, workRef: 'first-87654321' }
  const second = { ...betaWork, workRef: 'second-87654321' }
  const third = { ...betaWork, workRef: 'third-12345678' }
  const firstPlan = { ...betaPlan, id: 'plan-one-87654321' }
  const secondPlan = { ...betaPlan, id: 'plan-two-87654321' }
  const page = await startProjects(`/app/projects?workspaceId=${beta.workspaceId}&view=overview`, async (req) => {
    if (req.path === '/pa/works') return dataReply(req.id, [first, second, third])
    if (req.path === '/pa/schedules') return dataReply(req.id, [firstPlan, secondPlan])
    return undefined
  })
  page.work.push(second)
  const cards = await screen.findAllByRole('article', { name: first.title })
  expect(cards).toHaveLength(3)
  for (const card of cards) expect(card).not.toHaveTextContent(/#|Version/)
  expect(await screen.findByRole('article', { name: /#plan-one-87654321/ })).toBeVisible()
  expect(screen.getByRole('article', { name: /#plan-two-87654321/ })).toBeVisible()
  await page.user.click(within(cards[1]).getByRole('button', { name: second.title }))
  const details = await screen.findByRole('complementary', { name: second.title })
  await waitFor(() => expect(details).toBeVisible())
  expect(await within(details).findByText(`#${second.workRef}`)).toBeVisible()
  expect(within(details).getByText(`Version ${second.revision}`)).toBeVisible()
  expect(page.router.state.location.search.workRef).toEqual(second.workRef)
  await waitFor(() =>
    expect(page.requests).toContainEqual(
      expect.objectContaining({
        method: 'GET',
        path: `/pa/works/${second.workRef}/process`,
        params: expect.objectContaining({ workspaceId: beta.workspaceId, expectedRevision: second.revision })
      })
    )
  )
  expect(page.ensures()).toEqual([])
})

it.each([
  {
    route: '/app/projects',
    overview: `workspaceId=${beta.workspaceId}&view=conversation&`,
    params: 'workRef=%5B%22invalid%22%5D'
  },
  {
    route: '/app/projects',
    overview: `workspaceId=${beta.workspaceId}&view=conversation&`,
    params: `continueWorkRef=${encodeURIComponent(betaWork.workRef)}&workWorkspaceId=${beta.workspaceId}`
  },
  {
    route: '/app/projects',
    overview: `workspaceId=${beta.workspaceId}&view=conversation&`,
    params: `continueWorkRef=${encodeURIComponent(alphaWork.workRef)}&workWorkspaceId=${alpha.workspaceId}&expectedRevision=4`
  },
  {
    route: '/app/personal-assistant',
    overview: '',
    params: `continueWorkRef=${encodeURIComponent(alphaWork.workRef)}&workWorkspaceId=${alpha.workspaceId}`
  }
])('rejects malformed or mismatched deep links ($route?$params)', async ({ route, overview, params }) => {
  const page = await startProjects(`${route}?${overview}${params}`)
  expect(await screen.findByText(en['personal_assistant.work.unavailable'])).toBeVisible()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(page.requests.some(({ path }) => path.startsWith('/pa/works/'))).toBe(false)
  expect(page.ensures()).toEqual([])
  await page.user.click(screen.getByRole('button', { name: en['personal_assistant.work.remove'] }))
  expect(screen.queryByText(en['personal_assistant.work.unavailable'])).not.toBeInTheDocument()
  if (route === '/app/projects') expect(page.ensures()).toEqual([])
})

it.each([
  { project: alpha, item: alphaWork, coordinatorWorkspaceId: undefined },
  { project: beta, item: betaWork, coordinatorWorkspaceId: beta.workspaceId }
])(
  'preserves a draft while checking the referenced work again ($project.workspaceId)',
  async ({ project, item, coordinatorWorkspaceId }) => {
    const late = Promise.withResolvers<DataResponse>()
    let checkAgain = false
    let requestId = ''
    const page = await startProjects(
      `/app/projects?workspaceId=${project.workspaceId}&workRef=${encodeURIComponent(item.workRef)}`,
      async (req) => {
        if (
          checkAgain &&
          req.path.startsWith('/pa/works/') &&
          decodeURIComponent(req.path.slice('/pa/works/'.length)) === item.workRef &&
          req.params?.workspaceId === project.workspaceId
        ) {
          requestId = req.id
          return late.promise
        }
        return undefined
      }
    )
    const panel = await screen.findByRole('complementary', { name: item.title })
    await page.user.click(within(panel).getByRole('button', { name: 'Continue Editing' }))
    const draft = 'Keep these exact revisions in the draft.'
    const textbox = () => screen.getByRole('textbox', { name: en['personal_assistant.input.placeholder'] })
    const send = () => screen.getByRole('button', { name: en['chat.input.send'] })
    await page.type(draft)
    expect(send()).not.toHaveAttribute('aria-disabled', 'true')
    await act(async () => {
      checkAgain = true
      emitDataChange({ endpoint: '/pa/works', kind: 'membership', entityIds: ['other-work'] })
    })
    await waitFor(() => expect(requestId).toBeTruthy())
    expect(textbox()).toHaveTextContent(draft)
    expect(send()).toHaveAttribute('aria-disabled', 'true')
    await page.user.click(send())
    expect(page.sends()).toEqual([])

    await act(async () => {
      late.resolve(dataReply(requestId, item))
      await late.promise
    })
    await waitFor(() => expect(send()).not.toHaveAttribute('aria-disabled', 'true'))
    await page.user.click(send())
    expect(page.sends()).toEqual([
      {
        ...(coordinatorWorkspaceId && { coordinatorWorkspaceId }),
        workRef: item.workRef,
        expectedRevision: item.revision,
        userMessageParts: [{ type: 'text', text: draft }]
      }
    ])
  }
)

it('clears a revoked reference before permitting another project message', async () => {
  const page = await startProjects(
    `/app/projects?workspaceId=${beta.workspaceId}&workRef=${encodeURIComponent(betaWork.workRef)}`
  )
  const panel = await screen.findByRole('complementary', { name: betaWork.title })
  await page.user.click(within(panel).getByRole('button', { name: en['personal_assistant.work.continue'] }))
  await page.type('Draft for the now-removed work')
  page.work.splice(page.work.indexOf(betaWork), 1)
  act(() => emitDataChange({ endpoint: '/pa/works', kind: 'membership' }))
  expect(await screen.findByText(en['personal_assistant.work.unavailable'])).toBeVisible()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(screen.queryByText(betaWork.title)).not.toBeInTheDocument()
  expect(page.sends()).toEqual([])

  await page.user.click(screen.getByRole('button', { name: en['personal_assistant.work.remove'] }))
  expect(await screen.findByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toBeEmptyDOMElement()
  await page.type('A separate project question')
  await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
  expect(page.sends()).toEqual([
    {
      coordinatorWorkspaceId: beta.workspaceId,
      userMessageParts: [{ type: 'text', text: 'A separate project question' }]
    }
  ])
})

it.each([
  { project: alpha, item: alphaWork, owner: 'global', coordinatorWorkspaceId: undefined },
  { project: beta, item: betaWork, owner: 'project', coordinatorWorkspaceId: beta.workspaceId }
])(
  'keeps the draft and original work selection after closing a timeline preview ($owner owner)',
  async ({ project, item, coordinatorWorkspaceId }) => {
    const artifact = { fileEntryId: 'timeline-file', name: 'Comparison.pdf', mediaType: 'application/pdf' }
    const second: WorkCardData = {
      ...item,
      workRef: 'timeline/second-report',
      title: 'Comparison report',
      revision: 9,
      artifacts: [artifact]
    }
    const page = await startProjects(
      `/app/projects?workspaceId=${project.workspaceId}&workRef=${encodeURIComponent(item.workRef)}`
    )
    page.work.push(second)
    const selected = await screen.findByRole('complementary', { name: item.title })
    await page.user.click(within(selected).getByRole('button', { name: en['personal_assistant.work.continue'] }))
    const draft = 'Revise the figures in the original report.'
    await page.type(draft)

    const timeline = await screen.findByRole('log', { name: en['personal_assistant.conversation'] })
    await page.user.click(within(timeline).getByRole('button', { name: (name) => name.startsWith(second.title) }))
    const editor = screen.getByRole('textbox', { name: en['personal_assistant.input.placeholder'] })
    expect(editor).toHaveFocus()
    const preview = await screen.findByRole('complementary', { name: second.title })
    await waitFor(() => expect(preview).toBeVisible())
    await page.user.paste(' More.')
    expect(editor).toHaveTextContent(draft + ' More.')
    if (coordinatorWorkspaceId) {
      page.work[page.work.indexOf(second)] = { ...second, artifacts: [] }
      const before = page.requests.length
      await page.user.click(within(preview).getByRole('button', { name: artifact.name }))
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(en['personal_assistant.file_unavailable']))
      expect(page.requests.slice(before)).toContainEqual(
        expect.objectContaining({
          method: 'GET',
          path: `/pa/works/${encodeURIComponent(second.workRef)}`,
          params: expect.objectContaining({ workspaceId: coordinatorWorkspaceId })
        })
      )
      expect(commandRequest).not.toHaveBeenCalledWith('file.get_physical_path', expect.anything())
    }
    await page.user.click(within(preview).getByRole('button', { name: en['common.close_sidebar'] }))
    expect(screen.queryByRole('complementary', { name: second.title })).not.toBeInTheDocument()
    expect(editor).toHaveTextContent(draft + ' More.')
    expect(page.sends()).toEqual([])
    await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
    expect(page.sends()).toEqual([
      {
        ...(coordinatorWorkspaceId && { coordinatorWorkspaceId }),
        workRef: item.workRef,
        expectedRevision: item.revision,
        userMessageParts: [{ type: 'text', text: draft + ' More.' }]
      }
    ])
  }
)

it('closes a timeline preview after the pending revision is accepted', async () => {
  const page = await startProjects(
    `/app/projects?workspaceId=${alpha.workspaceId}&workRef=${encodeURIComponent(alphaWork.workRef)}`
  )
  const second = { ...alphaWork, workRef: 'timeline/other-report', title: 'Other report' }
  page.work.push(second)
  const selected = await screen.findByRole('complementary', { name: alphaWork.title })
  await page.user.click(within(selected).getByRole('button', { name: en['personal_assistant.work.continue'] }))
  const draft = 'Revise the original report first.'
  await page.type(draft)
  const pending = Promise.withResolvers<unknown>()
  const respond = commandRequest.getMockImplementation()!
  commandRequest.mockImplementation((route, input) =>
    route === 'ai.personal_assistant.submit' ? pending.promise : respond(route, input)
  )
  await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
  await waitFor(() =>
    expect(page.sends()).toEqual([
      {
        workRef: alphaWork.workRef,
        expectedRevision: alphaWork.revision,
        userMessageParts: [{ type: 'text', text: draft }]
      }
    ])
  )
  const timeline = await screen.findByRole('log', { name: en['personal_assistant.conversation'] })
  await page.user.click(within(timeline).getByRole('button', { name: (name) => name.startsWith(second.title) }))
  await screen.findByRole('complementary', { name: second.title })

  await act(async () => {
    pending.resolve(commandReply({ mode: 'accepted' }))
    await pending.promise
  })
  const preview = await screen.findByRole('complementary', { name: second.title })
  await waitFor(() => expect(preview).toBeVisible())
  await page.user.click(within(preview).getByRole('button', { name: en['common.close_sidebar'] }))
  expect(screen.queryByRole('complementary', { name: second.title })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: en['personal_assistant.work.remove'] })).not.toBeInTheDocument()

  const next = 'A new question after the revision.'
  await page.type(next)
  await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
  expect(page.sends()[1]).toEqual({ userMessageParts: [{ type: 'text', text: next }] })
})

it('stays in the newly opened project when an earlier attachment finishes preparing', async () => {
  const page = await startProjects(
    `/app/projects?workspaceId=${beta.workspaceId}&workRef=${encodeURIComponent(betaWork.workRef)}`
  )
  const selected = await screen.findByRole('complementary', { name: betaWork.title })
  await page.user.click(within(selected).getByRole('button', { name: en['personal_assistant.work.continue'] }))
  const firstDraft = 'Revise the original report with this attachment.'
  await page.type(firstDraft)

  const filename = 'comparison.txt'
  const path = `/tmp/${filename}`
  const fileEntryId = 'f0000000-0000-4000-8000-000000000001'
  const fileApi = window.api.file
  window.api.file = {
    ...fileApi,
    select: async () => [
      {
        id: path,
        path,
        name: filename,
        origin_name: filename,
        ext: '.txt',
        count: 1,
        size: 12,
        type: 'text',
        created_at: '2026-12-17T00:00:00.000Z'
      }
    ]
  }
  try {
    await page.user.click(await screen.findByRole('button', { name: en['settings.quickPanel.title'] }))
    await page.user.click(await screen.findByRole('button', { name: en['chat.input.upload.attachment'] }))
    expect(await screen.findByText(filename)).toBeVisible()
  } finally {
    window.api.file = fileApi
  }
  const copy = Promise.withResolvers<unknown>()
  const respond = commandRequest.getMockImplementation()!
  commandRequest.mockImplementation(async (route, input) => {
    if (route === 'file.create_internal_entry') return copy.promise
    if (route === 'file.get_physical_path') return commandReply('/tmp/cherry-storage/comparison.txt')
    if (route === 'file.get_metadata')
      return commandReply({ kind: 'file', mime: 'text/plain', type: 'text', createdAt: 0, size: 12 })
    return respond(route, input)
  })
  await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
  await waitFor(() =>
    expect(commandRequest).toHaveBeenCalledWith(
      'file.create_internal_entry',
      expect.objectContaining({ source: 'path', path, purpose: 'personal-assistant-upload' })
    )
  )
  expect(page.sends()).toEqual([])

  const projects = screen.getByRole('navigation', { name: en['title.projects'] })
  await page.user.click(within(projects).getByRole('link', { name: 'Reports · #12345678' }))
  const otherDraft = 'Keep my separate draft in the other project.'
  await page.type(otherDraft)
  await act(async () => {
    copy.resolve(commandReply({ id: fileEntryId }))
    await copy.promise
  })
  expect(page.sends()).toEqual([
    {
      coordinatorWorkspaceId: beta.workspaceId,
      workRef: betaWork.workRef,
      expectedRevision: betaWork.revision,
      userMessageParts: [
        { type: 'text', text: expect.stringMatching(/^Revise the original report with this attachment\. *$/) },
        { type: 'file', fileEntryId }
      ]
    }
  ])
  expect(within(projects).getByRole('link', { name: 'Reports · #12345678' })).toHaveAttribute('aria-current', 'page')
  expect(screen.getByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toHaveTextContent(
    otherDraft
  )
})

it.each([
  { project: alpha, item: alphaWork, coordinatorWorkspaceId: undefined },
  { project: beta, item: betaWork, coordinatorWorkspaceId: beta.workspaceId }
])(
  'keeps the newly opened project when an earlier submission returns ($project.workspaceId)',
  async ({ project, item, coordinatorWorkspaceId }) => {
    const page = await startProjects(
      `/app/projects?workspaceId=${project.workspaceId}&workRef=${encodeURIComponent(item.workRef)}`
    )
    const panel = await screen.findByRole('complementary', { name: item.title })
    await page.user.click(within(panel).getByRole('button', { name: en['personal_assistant.work.continue'] }))
    await page.type('Revise the first item.')
    const pending = Promise.withResolvers<unknown>()
    const respond = commandRequest.getMockImplementation()!
    commandRequest.mockImplementation((route, input) =>
      route === 'ai.personal_assistant.submit' ? pending.promise : respond(route, input)
    )
    await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
    await waitFor(() => expect(page.sends()).toHaveLength(1))
    const other = project === alpha ? beta : alpha
    await act(() =>
      page.router.navigate({ to: '/app/projects', search: { workspaceId: other.workspaceId, view: 'conversation' } })
    )
    const draft = 'Draft in another project.'
    await page.type(draft)
    await act(async () => {
      pending.resolve(commandReply({ mode: 'accepted' }))
      await pending.promise
    })
    expect(page.router.state.location.search).toMatchObject({ workspaceId: other.workspaceId })
    expect(screen.getByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toHaveTextContent(draft)
    expect(page.sends()).toEqual([
      {
        ...(coordinatorWorkspaceId && { coordinatorWorkspaceId }),
        workRef: item.workRef,
        expectedRevision: item.revision,
        userMessageParts: [{ type: 'text', text: 'Revise the first item.' }]
      }
    ])
  }
)

it('rejects a cross-project detail and clears an opened card when its authority is revoked', async () => {
  const page = await startProjects(
    `/app/projects?workspaceId=${beta.workspaceId}&workRef=${encodeURIComponent(alphaWork.workRef)}`
  )
  let panel = await screen.findByRole('complementary')
  expect(await within(panel).findByText(en['personal_assistant.work.unavailable'])).toBeVisible()
  expect(within(panel).queryByText(alphaWork.owner)).not.toBeInTheDocument()
  expect(page.requests.some(({ path }) => path.endsWith('/process'))).toBe(false)
  expect(page.ensures()).toEqual([])

  await page.user.click(within(panel).getByRole('button', { name: en['common.close_sidebar'] }))
  await page.user.click(await screen.findByRole('button', { name: betaWork.title }))
  panel = await screen.findByRole('complementary', { name: betaWork.title })
  await waitFor(() => expect(panel).toBeVisible())
  expect(await within(panel).findByText(betaWork.owner)).toBeVisible()
  page.work.splice(page.work.indexOf(betaWork), 1)
  act(() => emitDataChange({ endpoint: '/pa/works', kind: 'membership' }))
  expect(await within(panel).findByText(en['personal_assistant.work.unavailable'])).toBeVisible()
  expect(within(panel).queryByRole('button', { name: 'Continue Editing' })).not.toBeInTheDocument()
  expect(page.ensures()).toEqual([])
})

it.each([
  { project: alpha, item: alphaWork, coordinatorWorkspaceId: undefined },
  { project: beta, item: betaWork, coordinatorWorkspaceId: beta.workspaceId }
])(
  'continues the exact work through its authorized coordinator ($project.workspaceId)',
  async ({ project, item, coordinatorWorkspaceId }) => {
    const page = await startProjects(
      `/app/projects?workspaceId=${project.workspaceId}&workRef=${encodeURIComponent(item.workRef)}`
    )
    const panel = await screen.findByRole('complementary', { name: item.title })
    expect(await within(panel).findByText(item.owner)).toBeVisible()
    expect(page.ensures()).toEqual([])
    await page.user.click(within(panel).getByRole('button', { name: 'Continue Editing' }))
    expect(await screen.findByRole('button', { name: en['personal_assistant.work.remove'] })).toBeVisible()
    expect(page.sends()).toEqual([])
    expect(page.ensures().map(({ body }) => body)).toEqual([
      coordinatorWorkspaceId ? { workspaceId: coordinatorWorkspaceId } : undefined
    ])
    await page.type('Revise the figures')
    await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
    expect(page.sends()).toEqual([
      {
        ...(coordinatorWorkspaceId && { coordinatorWorkspaceId }),
        workRef: item.workRef,
        expectedRevision: item.revision,
        userMessageParts: [{ type: 'text', text: 'Revise the figures' }]
      }
    ])
  }
)
