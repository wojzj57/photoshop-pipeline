import { z } from 'zod'
import { editSchema } from '@photoshop-pipeline/image/schema'
import type { LayerRef } from './document.js'
import { compilePattern } from './pattern.js'

const text = z.string().refine((value) => value.trim().length > 0, 'Expected non-empty text')
const id = z.string().regex(/^[\w.-]+$/)
const size = z.int().positive()
const layerType = z.enum(['group', 'smartObject', 'image', 'text', 'shape', 'unknown'])
const types = z.union([layerType, z.array(layerType).min(1)])
const rect = z.strictObject({ x: z.int(), y: z.int(), width: size, height: size })
const path = text.refine((p) => p.split('/').every(Boolean), 'Use a path like Group/Layer')
const hasLocation = (s: { name?: string; path?: string }) => !!s.name !== !!s.path
const locationError = 'Specify exactly one of name or path'

/** A location constraint for a selection boundary: one of name/path, optionally pinned by a ref. */
const locator = z
  .strictObject({
    name: text.optional(),
    path: path.optional(),
    ref: z
      .strictObject({
        indices: z.array(z.int().nonnegative()).min(1).readonly(),
        id: z.int().nonnegative().optional(),
      })
      .readonly()
      .optional(),
  })
  .refine(hasLocation, locationError)

const selection = {
  name: text.optional(),
  path: path.optional(),
  type: types.optional(),
  required: z.boolean().optional(),
  visible: z.boolean().optional(),
  unique: z.boolean().optional(),
  locked: z.boolean().optional(),
  empty: z.boolean().optional(),
  within: locator.optional(),
  excludeSubtrees: z.array(locator).min(1).optional(),
  effectiveVisibleOnly: z.boolean().optional(),
}
const selector = z.strictObject(selection).refine(hasLocation, locationError)
/** Object `with` values are selectors and accept the same scope fields. */
const withSelector = selector
/** #2: an explicit frame taken from a shape layer's vector geometry. */
const vectorRect = z.strictObject({ vectorRect: withSelector })
const inside = z.union([selector, z.array(selector).min(1)]).optional()
const rule = z.strictObject({ ...selection, id: id.optional(), inside }).refine(hasLocation, locationError)
const pattern = text.refine((value) => {
  try {
    compilePattern(value)
    return true
  } catch {
    return false
  }
}, 'Expected a glob or /RE2 pattern/ with optional i flag, up to 512 characters')
const each = z
  .strictObject({
    mode: z.enum(['children', 'descendants', 'leaves']).optional(),
    type: types.optional(),
    match: pattern.optional(),
    include: pattern.optional(),
    exclude: pattern.optional(),
    visibleOnly: z.boolean().optional(),
  })
  .refine((s) => !s.match || !s.include, 'Use either match or include')

const preparation = z.union([
  z.strictObject({ hide: selector }),
  z.strictObject({ show: selector }),
  z.strictObject({ merge: z.literal(true) }),
  z.strictObject({ convertToSmartObject: z.literal(true) }),
])
const step = z.union([editSchema, z.strictObject({ preset: id })])
const file = text.regex(/\.(png|jpe?g|webp)$/i, 'Expected a PNG, JPEG or WebP file')
const quality = z.int().min(0).max(100).optional()
const edit = z.array(step).optional()
const variant = z.strictObject({ file, quality, edit })
const output = z
  .strictObject({
    id,
    ...selection,
    inside,
    each: each.optional(),
    with: z.union([text, withSelector, vectorRect, rect]).optional(),
    prepare: z.array(preparation).optional(),
    onEmpty: z.enum(['skip', 'error', 'export']).optional(),
    preservePngResolution: z.boolean().optional(),
    edit,
    quality,
    file: file.optional(),
    variants: z.array(variant).min(1).optional(),
  })
  .refine(hasLocation, locationError)
  .refine((o) => !!o.file !== !!o.variants, 'Specify exactly one of file or variants')

const rules = z.strictObject({
  canvas: z
    .strictObject({ width: size.optional(), height: size.optional() })
    .refine((c) => !!c.width || !!c.height, 'Missing canvas dimensions')
    .optional(),
  layers: z.array(rule).optional(),
})
export const pipelineSchema = z
  .strictObject({
    id,
    name: text.optional(),
    version: z.literal(1).optional(),
    script: text.regex(/^\.\/.+\.mjs$/u, 'Expected ./relative/path.mjs').optional(),
    presets: z.record(id, z.array(editSchema).min(1)).optional(),
    rules: rules.optional(),
    outputs: z.array(output).default([]),
  })
  .superRefine((p, ctx) => {
    const fail = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message })
    if (!p.outputs.length && !p.rules?.layers?.length && !p.rules?.canvas && !p.script) {
      fail([], 'Pipeline needs checks or outputs')
    }
    if (
      p.script &&
      (p.script.includes('\\') ||
        p.script
          .slice(2)
          .split('/')
          .some((x) => !x || x === '..' || x === '.'))
    ) {
      fail(['script'], 'Scripts must stay under the pipeline directory')
    }
    const ids = new Set<string>()
    p.outputs.forEach((out, i) => {
      if (ids.has(out.id)) fail(['outputs', i, 'id'], 'Duplicate output id ' + out.id)
      ids.add(out.id)
      function checkSteps(steps: typeof out.edit, path: (string | number)[]) {
        steps?.forEach((s, j) => {
          if ('preset' in s && !Object.hasOwn(p.presets ?? {}, s.preset)) {
            fail([...path, 'edit', j], 'Unknown preset ' + s.preset)
          }
        })
      }
      checkSteps(out.edit, ['outputs', i])
      out.variants?.forEach((v, j) => checkSteps(v.edit, ['outputs', i, 'variants', j]))
    })
  })

export type Pipeline = z.output<typeof pipelineSchema>
export type LayerType = z.output<typeof layerType>
export type Locator = z.output<typeof locator>
export type Selector = z.output<typeof selector>
export type Output = z.output<typeof output>
export type Rect = z.output<typeof rect>

/** A candidate of a failed selection, in panel order. */
export interface SelectionCandidate {
  path: string[]
  ref: LayerRef
  /** The first closed switch (self or an ancestor) when the candidate was hidden. */
  hiddenBy?: LayerRef
}
/** Locatable details attached to selection diagnostics. */
export interface SelectionInfo {
  at: string
  inside: LayerRef[]
  candidates: SelectionCandidate[]
}
export interface Diagnostic {
  severity: 'error' | 'warning' | 'info'
  code: string
  message: string
  outputId?: string
  layerId?: string
  path?: string
  selection?: SelectionInfo
  /** Locates the actual text layer when a text/font diagnostic is reported. */
  text?: {
    readonly inside: readonly LayerRef[]
    readonly layer: LayerRef
    readonly requested?: string
    readonly actual?: string
  }
}
