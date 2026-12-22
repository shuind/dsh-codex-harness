/** Shared wire codecs and RPC descriptors for Host/Client preset inspection. */
import { z } from 'zod'
import type { InvocationDescriptor, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'

export const PRESET_EDITOR_PACKAGE = '@shuind/dsh-codex-harness'
export const PRESET_EDITOR_SERVICE = 'codexPresetEditor'

export const presetIdSchema = z.string().min(1).max(256)

export const proModeSessionIdSchema = z.string().min(1).max(256)

export const proModeSetInputSchema = z.object({
  sessionId: proModeSessionIdSchema,
  enabled: z.boolean(),
})

export const proModeStateSchema = z.object({
  enabled: z.boolean(),
})

export const harnessUpdateResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('up-to-date'),
    currentVersion: z.string(),
    latestVersion: z.string(),
  }),
  z.object({
    status: z.literal('update-available'),
    currentVersion: z.string(),
    latestVersion: z.string(),
    releaseUrl: z.string(),
  }),
  z.object({
    status: z.literal('unavailable'),
    currentVersion: z.string(),
    reason: z.enum(['invalid-current-version', 'registry-unavailable', 'invalid-registry-response']),
  }),
])

export const codexSubagentModelsSchema = z.object({
  available: z.boolean(),
  models: z.array(z.object({
    id: z.string(),
    name: z.string(),
    efforts: z.array(z.string()),
    defaultEffort: z.string().optional(),
  })),
})

export const presetCatalogSchema = z.object({
  presets: z.array(z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    isDefault: z.boolean(),
  })),
  excludedCount: z.number(),
})

export const presetDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  composition: z.string(),
})

export const presetToolCatalogSchema = z.object({
  preset: z.string(),
  registeredOnly: z.literal(true),
  legacyCapabilities: z.object({
    planToolEnabled: z.boolean().optional(),
    patchToolEnabled: z.boolean().optional(),
  }).optional(),
  tools: z.array(z.object({
    name: z.string(),
    description: z.string(),
    conditional: z.boolean(),
    defaultDeferred: z.boolean().optional(),
    defaultHidden: z.boolean().optional(),
    addedFromPreset: z.string().optional(),
    codexTool: z.object({
      capability: z.enum(['planToolEnabled', 'patchToolEnabled']),
      presetEnabled: z.boolean(),
      presetOverridesLegacy: z.boolean().optional(),
    }).optional(),
    replacements: z.array(z.object({
      action: z.enum(['codex-plan', 'codex-patch']),
      tools: z.array(z.string()),
      available: z.boolean(),
      reason: z.enum(['conditional', 'target-exists']).optional(),
    })),
  })),
})

export const toolLibraryCatalogSchema = z.object({
  presets: z.array(z.object({
    id: z.string(),
    name: z.string(),
    isDefault: z.boolean(),
  })),
  tools: z.array(z.object({
    name: z.string(),
    fromPreset: z.string(),
    description: z.string(),
    nativePresets: z.array(z.string()),
    conflictPresets: z.array(z.string()).optional(),
    distinctVariant: z.boolean().optional(),
    requires: z.array(z.string()).optional(),
  })),
})

export const presetPromptCatalogSchema = z.object({
  preset: z.string(),
  sections: z.array(z.object({
    name: z.string(),
    label: z.string(),
    text: z.string().max(1_000_000),
    editable: z.boolean(),
    order: z.number().finite().optional(),
    complete: z.boolean().optional(),
    interpolate: z.boolean().optional(),
    reason: z.string().optional(),
    kind: z.enum(['section', 'context', 'conditional']).optional(),
    source: z.enum(['preset', 'overlay', 'host']).optional(),
    removable: z.boolean().optional(),
  })).max(200),
  toolSummary: z.object({
    count: z.number().int().min(0),
    schemaChars: z.number().int().min(0),
  }).optional(),
})

function descriptor(
  method: string,
  parameter: string | undefined,
  input: z.ZodType,
  output: z.ZodType,
): InvocationDescriptor {
  const id = `${PRESET_EDITOR_PACKAGE}#${PRESET_EDITOR_SERVICE}/${method}`
  const strictCodec = (typeSymbol: string, schema: z.ZodType) => ({
    mode: 'strict' as const,
    typeSymbol,
    create: () => schema,
  })
  return {
    id,
    service: PRESET_EDITOR_SERVICE,
    namespace: PRESET_EDITOR_SERVICE,
    method,
    invocation: { kind: 'direct' as const },
    parameters: parameter === undefined ? [] : [{
      name: parameter,
      wire: parameter,
      source: 'json' as const,
      codec: strictCodec(`${id}:${parameter}`, input),
    }],
    result: strictCodec(`${id}:result`, output),
  }
}

export function buildPresetEditorDescriptors(): readonly InvocationDescriptor[] {
  return [
    descriptor('catalog', undefined, z.unknown(), presetCatalogSchema),
    descriptor('tools', 'id', presetIdSchema, presetToolCatalogSchema),
    descriptor('toolLibrary', undefined, z.unknown(), toolLibraryCatalogSchema),
    descriptor('prompts', 'id', presetIdSchema, presetPromptCatalogSchema),
    descriptor('read', 'id', presetIdSchema, presetDefinitionSchema),
    descriptor('proModeGet', 'sessionId', proModeSessionIdSchema, proModeStateSchema),
    descriptor('proModeSet', 'input', proModeSetInputSchema, proModeStateSchema),
    descriptor('updateCheck', undefined, z.unknown(), harnessUpdateResultSchema),
    descriptor('codexSubagentModels', undefined, z.unknown(), codexSubagentModelsSchema),
  ]
}

export const presetEditorRemote = {
  package: PRESET_EDITOR_PACKAGE,
  descriptors: buildPresetEditorDescriptors(),
} satisfies TypertRemoteContribution

export default presetEditorRemote
