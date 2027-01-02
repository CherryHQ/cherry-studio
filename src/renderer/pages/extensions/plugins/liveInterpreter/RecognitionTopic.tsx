import { EngineSettings } from './EngineSettings'
import { LanguagesPanel } from './InterpreterFirstPage'
import { ProblemNotice } from './ProblemNotice'
import { useInterpreterSession, useInterpreterSetup } from './useInterpreterSetup'

export function RecognitionTopic() {
  const setup = useInterpreterSetup()
  const session = useInterpreterSession(setup)
  return (
    <div className="space-y-3">
      <EngineSettings setup={setup} />
      <ProblemNotice setup={setup} session={session} showSettings={false} />
      <LanguagesPanel setup={setup} session={session} />
    </div>
  )
}
