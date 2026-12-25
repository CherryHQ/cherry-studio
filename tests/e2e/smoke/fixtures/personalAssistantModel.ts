import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'

import * as z from 'zod'

import { type MockChatRequest, startMockChatServer } from '../../../helpers/http/mockChatServer'

export const paTools = {
  list: 'mcp__workspace__list_work',
  dispatch: 'mcp__workspace__dispatch_work',
  cancel: 'mcp__workspace__cancel_work',
  cron: 'mcp__schedules__cron',
  publish: 'mcp__workspace__send_to_user',
  render: 'mcp__gen_ui__render_ui',
  read: 'mcp__files__read_file',
  write: 'write',
  report: 'mcp__files__report_artifacts',
  search: 'tool_search'
} as const

const modelMessage = z.looseObject({
  role: z.string(),
  content: z.unknown().optional(),
  tool_call_id: z.string().optional()
})
const contentBlock = z.object({ text: z.string() })

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((part: unknown) => {
      const block = contentBlock.safeParse(part)
      return block.success ? [block.data.text] : []
    })
    .join('\n')
}

export function inspectRequest(request: MockChatRequest) {
  const messages = request.body.messages.map((message) => modelMessage.parse(message))
  const latest = messages.findLast(({ role }) => role === 'user' || role === 'tool' || role === 'assistant')
  return {
    latestRole: latest?.role,
    latestText: textOf(latest?.content),
    latestToolCall: latest?.tool_call_id,
    currentUserText: textOf(messages.findLast(({ role }) => role === 'user')?.content),
    containsUserText: (marker: string) =>
      messages.some(({ role, content }) => role === 'user' && textOf(content).includes(marker)),
    containsText: (marker: string) => messages.some(({ content }) => textOf(content).includes(marker))
  }
}

export function toolText(request: MockChatRequest, expectedCall: string): string {
  const tail = inspectRequest(request)
  if (tail.latestRole !== 'tool' || tail.latestToolCall !== expectedCall)
    throw new Error(`Expected the tool result for ${expectedCall}`)
  return tail.latestText
}

export function toolJson<T>(request: MockChatRequest, expectedCall: string, schema: z.ZodType<T>): T {
  const text = toolText(request, expectedCall)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error(`Invalid JSON returned for ${expectedCall}`)
  }
  const result = schema.safeParse(raw)
  if (!result.success) throw new Error(`Unexpected response shape for ${expectedCall}`)
  return result.data
}

const workIdentity = z.object({
  work_id: z.string().min(1),
  revision: z.int().positive(),
  session_id: z.string().min(1),
  delivery_id: z.string().min(1)
})
export const workListShape = z.object({
  materials: z.array(z.string()),
  work: z.array(
    workIdentity.extend({
      item: z.int().positive(),
      title: z.string(),
      status: z.string(),
      results: z
        .array(z.object({ delivery_id: z.string().min(1), file_entry_id: z.string().min(1), name: z.string() }))
        .optional()
    })
  )
})
export const acceptedShape = workIdentity.extend({ accepted: z.literal(true), item: z.int().positive() })
const declaration = z.object({ id: z.uuid(), sourceId: z.string().min(1) })
export const publicationShape = z.object({ message_id: z.uuid(), pa: declaration })
export const artifactShape = z.strictObject({ message_id: z.uuid(), delivered: z.int().positive() })

export function inputMaterialLabel(materials: string[], filename: string): string {
  const matches = materials.flatMap((material) => {
    const match = /^(file_[0-9a-f]{16}|f[1-9][0-9]*) (.+)$/.exec(material)
    return match && match[2] === JSON.stringify(filename) ? [match[1]] : []
  })
  if (matches.length !== 1) throw new Error('Expected one selected input label for the fixture filename')
  return matches[0]
}

export function uploadedFileHandle(request: MockChatRequest, filename: string): string {
  const lines = inspectRequest(request)
    .currentUserText.split('\n')
    .map((line) => line.replace(/^- /, ''))
  const handle = inputMaterialLabel(lines, filename)
  assert.ok(handle.startsWith('file_'), 'Expected the file handle in the current model input')
  return handle
}

export function completedArtifact(work: z.output<typeof workListShape>['work'], ref: string, filename: string) {
  const entry = work.find((item) => item.work_id === ref && item.status === 'consumed')
  const artifact = entry?.results?.filter(({ name }) => name === filename)
  if (artifact?.length !== 1) throw new Error('Expected one result file for the receipted work reference')
  const { delivery_id, file_entry_id } = artifact[0]
  if (delivery_id !== entry?.delivery_id) throw new Error('The artifact belongs to another delivery')
  return { delivery_id, file_entry_id }
}

export function modelInputId(text: string) {
  const matches = [...text.matchAll(/<request input_id="([^"]+)" \/>/g)]
  if (matches.length !== 1) throw new Error('Expected one input ID')
  return matches[0][1]
}

export function modelAssignmentId(text: string) {
  const matches = [...text.matchAll(/<assignment [^>]*assignment_id="([^"]+)"/g)]
  if (matches.length !== 1) throw new Error('Expected one assignment ID')
  return matches[0][1]
}

export function modelWorkDelivery(text: string) {
  const matches = [...text.matchAll(/<work [^>]*delivery_id="([^"]+)"/g)]
  if (matches.length !== 1) throw new Error('Expected one selected work delivery')
  return { delivery_id: matches[0][1] }
}

export function modelResultVersion(text: string) {
  const matches = [...text.matchAll(/<result [^>]*work_id="([^"]+)" revision="(\d+)"/g)]
  if (matches.length !== 1) throw new Error('Expected one result version')
  return { work_id: matches[0][1], expected_revision: Number(matches[0][2]) }
}

type Evidence =
  | { event: 'provider request'; ordinal: number }
  | { event: 'unclaimed request closed'; ordinal: number }
  | { event: 'request'; step: string }
  | { event: 'tool call'; step: string; id: string; name: string }
  | { event: 'tool result'; step: string; id: string; outcome: 'returned' | 'rejected' }
  | { event: 'answer'; step: string }

export async function startPersonalAssistantModel() {
  const server = await startMockChatServer()
  const events = new EventEmitter()
  const pending = new Set<MockChatRequest>()
  const evidence: Evidence[] = []
  let closed = false
  let nextId = 0
  let received = 0
  let unclaimedClosed = 0
  let listenerError: unknown
  const receive = (async () => {
    for (;;) {
      if (closed) return
      try {
        const request = await server.nextRequest(1_000)
        const ordinal = ++received
        pending.add(request)
        evidence.push({ event: 'provider request', ordinal })
        void request.closed.then(() => {
          if (!pending.delete(request)) return
          unclaimedClosed++
          evidence.push({ event: 'unclaimed request closed', ordinal })
        })
        events.emit('changed')
      } catch (error) {
        if (closed) return
        if (error instanceof Error && error.message.startsWith('Timed out waiting for a mock chat request')) continue
        listenerError = error
        events.emit('changed')
        return
      }
    }
  })()

  async function next(
    step: string,
    matches: (message: ReturnType<typeof inspectRequest>) => boolean,
    timeout = 45_000
  ) {
    const signal = AbortSignal.timeout(timeout)
    for (;;) {
      if (closed) throw new Error('The local model is already closed')
      if (listenerError) throw listenerError
      const request = Array.from(pending).find((incoming) => matches(inspectRequest(incoming)))
      if (request) {
        pending.delete(request)
        evidence.push({ event: 'request', step })
        return request
      }
      try {
        await once(events, 'changed', { signal })
      } catch (error) {
        if (!signal.aborted) throw error
        throw new Error(`No scripted provider request for ${step}`, { cause: error })
      }
    }
  }

  return {
    baseUrl: server.baseUrl,
    modelId: server.modelId,
    evidence,
    next,
    user(step: string, marker: string) {
      return next(step, ({ latestRole, latestText }) => latestRole === 'user' && latestText.includes(marker))
    },
    async follow(step: string, call: string) {
      const request = await next(
        step,
        ({ latestRole, latestToolCall }) => latestRole === 'tool' && latestToolCall === call
      )
      const output = toolText(request, call)
      const rejected = /unavailable|denied|declined|could not be confirmed/i.test(output)
      evidence.push({ event: 'tool result', step, id: call, outcome: rejected ? 'rejected' : 'returned' })
      return request
    },
    call(request: MockChatRequest, step: string, name: string, args: Record<string, unknown>) {
      const id = `pa-smoke-${++nextId}`
      request.completeToolCall({ id, name, arguments: args })
      evidence.push({ event: 'tool call', step, id, name })
      return id
    },
    answer(request: MockChatRequest, step: string, text: string) {
      request.complete(text)
      evidence.push({ event: 'answer', step })
    },
    unexpectedRequests: () => pending.size + unclaimedClosed,
    async close() {
      closed = true
      events.emit('changed')
      await server.close()
      await receive
    }
  }
}

export type PersonalAssistantModel = Awaited<ReturnType<typeof startPersonalAssistantModel>>

export async function callTool(
  model: PersonalAssistantModel,
  request: MockChatRequest,
  step: string,
  name: string,
  args: Record<string, unknown>
) {
  const call = model.call(request, step, name, args)
  return { request: await model.follow(step, call), call }
}

export async function reportFiles(
  model: PersonalAssistantModel,
  request: MockChatRequest,
  step: string,
  args: Record<string, unknown>
) {
  const tools = z.array(z.object({ function: z.object({ name: z.string() }) })).parse(request.body.tools)
  if (!tools.some((tool) => tool.function.name === paTools.report)) {
    const found = await callTool(model, request, 'find the file delivery tool', paTools.search, {
      query: paTools.report,
      limit: 1
    })
    request = found.request
  }
  return callTool(model, request, step, paTools.report, args)
}

export function workerRequest(model: PersonalAssistantModel, prompt: string) {
  return model.next(
    'worker received delivery',
    ({ latestRole, latestText }) =>
      latestRole === 'user' &&
      latestText.includes(prompt) &&
      latestText.includes('"schema":"cherry.work.v1","kind":"request"')
  )
}

export const isCompletion = ({ latestRole, latestText }: ReturnType<typeof inspectRequest>) =>
  latestRole === 'user' && /<result [^>]*delivery_id="[^"]+" status="completed"/.test(latestText)

export async function receiptResult(
  model: PersonalAssistantModel,
  filename: string,
  message: string,
  continuation?: MockChatRequest
) {
  const receipt = continuation ?? (await model.next('receive work completion', isCompletion))
  const work = modelResultVersion(inspectRequest(receipt).currentUserText)
  const list = await callTool(model, receipt, 'inspect receipted work', paTools.list, {})
  const listed = toolJson(list.request, list.call, workListShape)
  return {
    ...list,
    args: { summary: message, ...work, artifacts: [completedArtifact(listed.work, work.work_id, filename)] }
  }
}

export type ScriptFile = { name: string; visible: string }
export type SourceFile = { name: string; marker: string; value: number }

export async function writeResult(
  model: PersonalAssistantModel,
  request: MockChatRequest,
  artifact: ScriptFile,
  source?: SourceFile,
  forbidden?: { handle: string; file: SourceFile },
  previous?: ScriptFile
) {
  if (previous) {
    const current = await callTool(model, request, 'read the current report before revising it', 'read', {
      path: previous.name
    })
    assert.ok(
      toolText(current.request, current.call).includes(previous.visible),
      'Revision did not read the exact previous report'
    )
    request = current.request
  }
  if (source) {
    const input = inspectRequest(request)
    const handles = [...new Set(input.currentUserText.match(/\bfile_[0-9a-f]{16}\b/g) ?? [])]
    assert.equal(handles.length, 1, 'Worker should receive only the authorized attachment handle')
    assert.ok(input.currentUserText.includes(source.name), 'Worker did not receive the selected CSV')
    const reader = await callTool(model, request, 'discover reader', paTools.search, { query: paTools.read, limit: 1 })
    request = reader.request
    if (forbidden) {
      assert.ok(!input.containsText(forbidden.file.marker), 'Worker prompt exposed unselected attachment bytes')
      assert.ok(!input.currentUserText.includes(forbidden.handle), 'Worker received an unselected attachment handle')
      const denied = await callTool(model, request, 'probe unselected attachment', paTools.read, {
        filename: forbidden.handle
      })
      const output = toolText(denied.request, denied.call)
      assert.ok(output.includes('Attachment is unavailable'), 'Unselected attachment read must be denied')
      assert.ok(!output.includes(forbidden.file.marker), 'Attachment denial exposed unselected bytes')
      const byName = await callTool(model, denied.request, 'try the selected display name', paTools.read, {
        filename: source.name
      })
      const hint = toolText(byName.request, byName.call)
      assert.ok(hint.includes(handles[0]), 'Reader did not identify the selected attachment handle')
      assert.ok(!hint.includes(source.marker), 'A display name must not open a file')
      assert.ok(
        !hint.includes(forbidden.handle) && !hint.includes(forbidden.file.marker),
        'Correction exposed another attachment'
      )
      request = byName.request
    }
    const read = await callTool(model, request, 'read selected attachment', paTools.read, { filename: handles[0] })
    const result = toolText(read.request, read.call)
    assert.ok(result.includes(`${source.marker},${source.value}`), 'Worker could not read the selected CSV')
    request = read.request
  }
  const written = await callTool(model, request, 'write workspace result', paTools.write, {
    path: artifact.name,
    content: `${artifact.visible}\n`
  })
  assert.ok(/successfully wrote/i.test(toolText(written.request, written.call)), 'Worker could not write the report')
  const registered = await reportFiles(model, written.request, 'register report', {
    artifacts: [{ path: artifact.name }]
  })
  assert.equal(toolText(registered.request, registered.call), 'Recorded 1 artifact(s).')
  model.answer(registered.request, 'finish worker', 'Managed report produced.')
}
