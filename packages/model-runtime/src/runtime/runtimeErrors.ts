export class AiCoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly context?: Record<string, unknown>,
    public readonly cause?: Error
  ) {
    super(message)
    this.name = 'AiCoreError'

    if (cause?.stack) {
      this.stack = `${this.stack}\nCaused by: ${cause.stack}`
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      context: this.context,
      cause: this.cause
        ? {
            name: this.cause.name,
            message: this.cause.message
          }
        : undefined
    }
  }
}

export class RecursiveDepthError extends AiCoreError {
  constructor(requestId: string, currentDepth: number, maxDepth: number) {
    super('RECURSIVE_DEPTH_EXCEEDED', `Maximum recursive depth (${maxDepth}) exceeded at depth ${currentDepth}`, {
      requestId,
      currentDepth,
      maxDepth
    })
    this.name = 'RecursiveDepthError'
  }
}

export class ModelResolutionError extends AiCoreError {
  constructor(modelId: string, providerId: string, cause?: Error) {
    super('MODEL_RESOLUTION_FAILED', `Failed to resolve model: ${modelId}`, { modelId, providerId }, cause)
    this.name = 'ModelResolutionError'
  }
}

export class ParameterValidationError extends AiCoreError {
  constructor(paramName: string, reason: string, value?: unknown) {
    super('PARAMETER_VALIDATION_FAILED', `Invalid parameter '${paramName}': ${reason}`, {
      paramName,
      reason,
      value
    })
    this.name = 'ParameterValidationError'
  }
}

export class PluginExecutionError extends AiCoreError {
  constructor(pluginName: string, hookName: string, cause: Error) {
    super(
      'PLUGIN_EXECUTION_FAILED',
      `Plugin '${pluginName}' failed in hook '${hookName}'`,
      { pluginName, hookName },
      cause
    )
    this.name = 'PluginExecutionError'
  }
}

export class ProviderConfigError extends AiCoreError {
  constructor(providerId: string, reason: string) {
    super('PROVIDER_CONFIG_ERROR', `Provider '${providerId}' configuration error: ${reason}`, {
      providerId,
      reason
    })
    this.name = 'ProviderConfigError'
  }
}

export class TemplateLoadError extends AiCoreError {
  constructor(templateName: string, cause?: Error) {
    super('TEMPLATE_LOAD_FAILED', `Failed to load template: ${templateName}`, { templateName }, cause)
    this.name = 'TemplateLoadError'
  }
}

export class ImageGenerationError extends Error {
  constructor(
    message: string,
    public providerId?: string,
    public modelId?: string,
    public cause?: Error
  ) {
    super(message)
    this.name = 'ImageGenerationError'

    const capture = (
      Error as ErrorConstructor & {
        captureStackTrace?: (target: object, ctor?: abstract new (...args: never[]) => object) => void
      }
    ).captureStackTrace
    if (capture) {
      capture(this, ImageGenerationError)
    }
  }
}

export class ImageModelResolutionError extends ImageGenerationError {
  constructor(modelId: string, providerId?: string, cause?: Error) {
    super(
      `Failed to resolve image model: ${modelId}${providerId ? ` for provider: ${providerId}` : ''}`,
      providerId,
      modelId,
      cause
    )
    this.name = 'ImageModelResolutionError'
  }
}

export class ProviderCreationError extends Error {
  constructor(
    message: string,
    public providerId: string,
    public cause: Error
  ) {
    super(message)
    this.name = 'ProviderCreationError'
  }
}

export class ProviderInitializationError extends Error {
  constructor(
    message: string,
    public providerId?: string,
    public cause?: Error
  ) {
    super(message)
    this.name = 'ProviderInitializationError'
  }
}
