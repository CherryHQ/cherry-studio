import { ROOT_CONTEXT, TraceFlags, trace } from '@opentelemetry/api'
import type { TelemetrySettings } from 'ai'

import { AdapterTracer, TRACER_NAME } from '../../../observability'
import type { RequestScope } from './scope'

export function buildTelemetry(scope: RequestScope): TelemetrySettings | undefined {
  if (scope.privateDiagnostics) return undefined
  const topicId = scope.traceContext?.topicId ?? scope.requestContext.topicId
  if (!topicId) return undefined

  const parentContext = scope.traceContext
    ? trace.setSpanContext(ROOT_CONTEXT, {
        traceId: scope.traceContext.traceId,
        spanId: scope.traceContext.rootSpanId,
        traceFlags: TraceFlags.SAMPLED,
        isRemote: true
      })
    : undefined
  const modelName = scope.model.name ?? scope.model.id
  return {
    isEnabled: true,
    recordInputs: false,
    recordOutputs: false,
    tracer: new AdapterTracer(trace.getTracer(TRACER_NAME), topicId, modelName, parentContext),
    functionId: `ai-request-${scope.requestContext.requestId}`,
    metadata: {
      providerId: String(scope.sdkConfig.providerId),
      modelId: scope.sdkConfig.modelId,
      topicId,
      modelName,
      'trace.topicId': topicId,
      'trace.modelName': modelName
    }
  }
}
