import { EngineCards } from './EngineCards'
import { LanguagesPanel } from './InterpreterFirstPage'
import { ProblemNotice } from './ProblemNotice'
import { useInterpreterSession, useInterpreterSetup } from './useInterpreterSetup'

export function RecognitionTopic() {
  const setup = useInterpreterSetup()
  const session = useInterpreterSession(setup)
  return (
    <div className="space-y-3">
      <ProblemNotice setup={setup} session={session} />
      <LanguagesPanel setup={setup} session={session} />
      <EngineCards setup={setup} />
    </div>
  )
}
