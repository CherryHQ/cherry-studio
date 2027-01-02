import { application } from '@application'
import { interpretationIpcError } from '@main/ai/interpretation/InterpretationRuntimeError'
import type { InterpretationSessionService } from '@main/ai/interpretation/InterpretationSessionService'
import type { InterpretationMicrophoneService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneService'
import type { InterpretationMicrophoneTestService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneTestService'
import type { interpretationRequestSchemas } from '@shared/ipc/schemas/interpretation'
import type { IpcHandlersFor } from '@shared/ipc/types'

async function callInterpretation<T>(operation: (service: InterpretationSessionService) => T | Promise<T>): Promise<T> {
  try {
    return await operation(application.get('InterpretationSessionService'))
  } catch (error) {
    throw interpretationIpcError(error)
  }
}

async function callMicrophone<T>(operation: (service: InterpretationMicrophoneService) => T | Promise<T>): Promise<T> {
  try {
    return await operation(application.get('InterpretationMicrophoneService'))
  } catch (error) {
    throw interpretationIpcError(error)
  }
}

async function callMicrophoneTest<T>(
  operation: (service: InterpretationMicrophoneTestService) => T | Promise<T>
): Promise<T> {
  try {
    return await operation(application.get('InterpretationMicrophoneTestService'))
  } catch (error) {
    throw interpretationIpcError(error)
  }
}

export const interpretationHandlers: IpcHandlersFor<typeof interpretationRequestSchemas> = {
  'ai.interpretation.engine.list': () => callInterpretation((service) => service.listEngines()),
  'ai.interpretation.session.start': (input) => callInterpretation((service) => service.start(input)),
  'ai.interpretation.session.set_directions': ({ sessionId, directions }) =>
    callInterpretation((service) => service.setDirections(sessionId, directions)),
  'ai.interpretation.session.pause': ({ sessionId }) => callInterpretation((service) => service.pause(sessionId)),
  'ai.interpretation.session.resume': ({ sessionId }) => callInterpretation((service) => service.resume(sessionId)),
  'ai.interpretation.session.stop': ({ sessionId }) => callInterpretation((service) => service.stop(sessionId)),
  'ai.interpretation.session.get_snapshot': () => callInterpretation((service) => service.getSnapshot()),
  'ai.interpretation.microphone.get_state': () => callMicrophone((service) => service.getState()),
  'ai.interpretation.microphone.open_settings': () => callMicrophone((service) => service.openSettings()),
  'ai.interpretation.microphone.begin_test': (_input, { senderId }) =>
    callMicrophoneTest((service) => service.begin(senderId)),
  'ai.interpretation.microphone.write_test': (input, { senderId }) =>
    callMicrophoneTest((service) => service.write(senderId, input)),
  'ai.interpretation.microphone.finish_test': (input, { senderId }) =>
    callMicrophoneTest((service) => service.finish(senderId, input)),
  'ai.interpretation.system_sound.get_state': () => callMicrophone((service) => service.getSystemSoundState()),
  'ai.interpretation.system_sound.open_settings': () => callMicrophone((service) => service.openSystemSoundSettings()),
  'ai.interpretation.system_sound.begin_check': (_input, { senderId }) =>
    callMicrophone((service) => service.beginSystemSoundCheck(senderId)),
  'ai.interpretation.system_sound.finish_check': (input, { senderId }) =>
    callMicrophone((service) => service.finishSystemSoundCheck(senderId, input)),
  'ai.interpretation.caption_window.set_layout': async (layout, { senderId }) =>
    application.get('InterpretationCaptionWindowService').setLayout(senderId, layout),
  'ai.interpretation.caption_window.drag': async (step, { senderId }) =>
    application.get('InterpretationCaptionWindowService').drag(senderId, step),
  'ai.interpretation.caption_window.move_by': async (offset, { senderId }) =>
    application.get('InterpretationCaptionWindowService').moveBy(senderId, offset),
  'ai.interpretation.capture.attach': (_input, { senderId }) => callMicrophone((service) => service.attach(senderId)),
  'ai.interpretation.capture.report': (input, { senderId }) =>
    callMicrophone((service) => service.report(senderId, input)),
  'ai.interpretation.capture.write': (input, { senderId }) =>
    callMicrophone((service) => service.write(senderId, input))
}
