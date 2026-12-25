import * as z from 'zod'

import { MODEL_TASK, objectValues } from '@cherrystudio/provider-registry'
import {
  localChatSettingsPatchSchema,
  localChatSettingsSchema,
  localMemoryModeSchema
} from '@shared/data/presets/localLlm'
import {
  isValidLocalModelBundleId,
  LOCAL_CHAT_MODEL_FITS,
  LOCAL_INFERENCE_RUNTIMES,
  LOCAL_MODEL_DOWNLOAD_RESULTS,
  LOCAL_MODEL_ERROR_CODES,
  LOCAL_MODEL_HARDWARE_VENDORS,
  LOCAL_MODEL_STATUS_HINT_CODES,
  LOCAL_MODEL_STATUSES
} from '@shared/data/presets/localModel'
import { ModelSchema } from '@shared/data/types/model'

import { defineRoute } from '../define'

/**
 * Local downloadable model IPC — drives the model cards in the Environment
 * Dependencies settings. Every lifecycle route is parameterized by the bundle `id`
 * and dispatches through the local-model facade, so shipping another model adds a catalog
 * entry, not a route. `local_model.list` is what makes the cards catalog-driven;
 * the acceleration capability route reports platform support. Main publishes live
 * status through Shared Cache; this schema only defines the command surface.
 */

/** Input shared by routes that target one installable bundle. */
const bundleIdSchema = z.string().refine(isValidLocalModelBundleId, 'Invalid local model bundle id')
const bundleInput = z.object({ id: bundleIdSchema })

const backend = z.enum(['metal', 'cpu', 'cuda', 'vulkan'])
const chatRelease = z.object({
  runtimeVersion: z.string().optional(),
  releaseId: z.string(),
  capabilities: ModelSchema.shape.capabilities,
  engine: z.string().min(1),
  contextSize: z.number(),
  weightBytes: z.number()
})

const sessionInfo = z.object({
  engine: z.string().min(1),
  slots: z.int32().positive().optional(),
  backend: backend.optional(),
  effectiveContextSize: z.int32().positive().optional(),
  gpuLayers: z.int32().nonnegative().optional(),
  placement: z.enum(['gpu', 'split']).optional(),
  fallbackReason: z.enum(['initialization', 'allocation', 'no_gpu_layers']).optional()
})
export type LocalSessionInfo = z.infer<typeof sessionInfo>

// ── Request: renderer→main calls (zod values, always parsed) ──
export const localModelRequestSchemas = {
  'local_model.load': defineRoute({ input: bundleInput, output: z.void() }),
  'local_model.unload': defineRoute({ input: bundleInput, output: z.void() }),
  'local_model.cancel_load': defineRoute({ input: bundleInput, output: z.void() }),
  'local_model.get_loaded_models': defineRoute({
    input: z.void(),
    output: z
      .object({ id: bundleIdSchema, state: z.enum(['loading', 'running', 'loaded']), session: sessionInfo.optional() })
      .nullable()
  }),
  'local_model.update_runtime': defineRoute({ input: bundleInput, output: z.enum(LOCAL_MODEL_DOWNLOAD_RESULTS) }),
  'local_model.get_chat_settings': defineRoute({
    input: bundleInput,
    output: z.object({
      settings: localChatSettingsSchema,
      defaults: localChatSettingsSchema,
      maxContextSize: z.int32().positive(),
      engine: chatRelease.shape.engine.optional(),
      effectiveContextSize: z.int32().positive().optional()
    })
  }),
  'local_model.set_chat_settings': defineRoute({
    input: bundleInput.extend({ settings: localChatSettingsPatchSchema }),
    output: z.void()
  }),
  'local_model.get_available_memory': defineRoute({ input: z.void(), output: z.number().nonnegative() }),
  'local_model.get_runtime_info': defineRoute({
    input: z.void(),
    output: z.object({
      activeChat: z
        .object({
          modelId: bundleIdSchema,
          engine: chatRelease.shape.engine,
          backend,
          slots: z.int32().positive(),
          effectiveContextSize: z.number().positive().optional(),
          gpuLayers: z.int32().nonnegative().optional(),
          firstTokenMs: z.number().nonnegative().optional(),
          tokensPerSecond: z.number().nonnegative().optional()
        })
        .optional(),
      onnxProvider: z.enum(['coreml', 'directml', 'cpu']),
      runtimes: z.array(z.object({ id: z.enum(LOCAL_INFERENCE_RUNTIMES), installed: z.boolean() }))
    })
  }),
  // Everything installable, in catalog order. `task` is what the cards render
  // their name/icon from, so a new bundle needs no component change. Chat models add the
  // estimated memory at the default context size and how that fits this machine; `host`
  // is the machine snapshot those fit ratings were computed from.
  'local_model.list': defineRoute({
    input: z.void(),
    output: z.object({
      host: z.object({
        platform: z.string(),
        arch: z.string(),
        cpu: z.string(),
        vram: z
          .object({ totalBytes: z.number().positive(), freeBytes: z.number().nonnegative().optional() })
          .optional(),
        gpu: z.string().optional(),
        /** Vendor of {@link gpu}; the chat models tuned for it are this machine's. */
        gpuVendor: z.enum(LOCAL_MODEL_HARDWARE_VENDORS).optional(),
        /** Detected NPU. Reported only; no inference path uses it. */
        npu: z.string().optional(),
        totalBytes: z.number(),
        availableBytes: z.number(),
        diskFreeBytes: z.number().optional(),
        backend,
        /** Every chat backend for this platform; `notApplicable` ones cannot run on this machine. */
        engines: z.array(
          z.object({
            backend,
            status: z.enum(['active', 'available', 'notApplicable'])
          })
        ),
        /** A GPU runtime failed to initialize and chat inference now runs on the CPU. */
        fellBackToCpu: z.boolean()
      }),
      models: z.array(
        z.object({
          id: bundleIdSchema,
          task: z.enum(objectValues(MODEL_TASK)),
          weightBytes: z.number().optional(),
          updateBytes: z.number().nonnegative().optional(),
          versions: z
            .object({
              runtimeUpdate: z.boolean().optional(),
              runtimeUpdateVersion: z.string().optional(),
              installed: chatRelease.optional(),
              pending: chatRelease.optional(),
              available: chatRelease.optional()
            })
            .optional(),
          tunedFor: z.enum(LOCAL_MODEL_HARDWARE_VENDORS).optional(),
          priority: z.number().optional(),
          fitSource: z.enum(['cloud', 'local']).optional(),
          display: z
            .object({
              name: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
              summary: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
              vendor: z.string().optional(),
              quant: z.string().optional(),
              repoLinks: z.array(z.string()).optional()
            })
            .optional(),
          memory: z
            .object({
              bytes: z.number().optional(),
              budgetBytes: z.number().optional(),
              suggestedContextSize: z.number().optional(),
              backend: backend.optional(),
              mode: localMemoryModeSchema.optional(),
              slots: z.int32().positive().optional(),
              pressure: z.boolean().optional(),
              contextSize: z.number().optional(),
              fit: z.enum(LOCAL_CHAT_MODEL_FITS)
            })
            .optional()
        })
      )
    })
  }),
  // `errorCode` explains failures; `hintCode` explains complete model files with a
  // missing shared runtime without changing the download-ready status.
  'local_model.get_status': defineRoute({
    input: bundleInput,
    output: z.object({
      status: z.enum(LOCAL_MODEL_STATUSES),
      missingAccelerator: z.boolean().optional(),
      errorCode: z.enum(LOCAL_MODEL_ERROR_CODES).optional(),
      errorDetail: z
        .object({
          target: z.string().max(256),
          attempts: z
            .array(
              z.object({
                url: z.string().max(1024),
                status: z.number().int().optional(),
                reason: z.string().max(96)
              })
            )
            .max(4)
        })
        .optional(),
      hintCode: z.enum(LOCAL_MODEL_STATUS_HINT_CODES).optional()
    })
  }),
  // All coalesced callers receive the same terminal result; only genuine failures reject.
  'local_model.download': defineRoute({
    input: bundleInput.extend({
      repairAccelerator: z.boolean().optional(),
      releaseId: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
    }),
    output: z.object({ result: z.enum(LOCAL_MODEL_DOWNLOAD_RESULTS) })
  }),
  'local_model.cancel': defineRoute({ input: bundleInput, output: z.void() }),
  // `removed: false` means the model was kept because something still depends on it
  // (an embedding model still wired to a knowledge base); the weights are not deleted.
  'local_model.remove': defineRoute({ input: bundleInput, output: z.object({ removed: z.boolean() }) })
}
