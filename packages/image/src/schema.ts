import { z } from 'zod'

const dimension = z.number().int().positive().max(32768)
const percent = z.string().regex(/^(?:\d+(?:\.\d+)?|\.\d+)%$/)
const measure = z.union([z.number().finite().nonnegative(), percent])
const positiveMeasure = z.union([
  z.number().finite().positive(),
  percent.refine((value) => Number(value.slice(0, -1)) > 0, 'Percentage must be positive'),
])
const position = z.strictObject({
  x: z.enum(['left', 'center', 'right']).optional(),
  y: z.enum(['top', 'center', 'bottom']).optional(),
})
const cropRect = z.strictObject({ x: measure, y: measure, width: positiveMeasure, height: positiveMeasure })
const cropEdges = z
  .strictObject({
    left: measure.optional(),
    right: measure.optional(),
    top: measure.optional(),
    bottom: measure.optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined), 'At least one edge is required')
const trimEdges = z
  .strictObject({
    // exactOptional rejects an explicitly provided `undefined`, which Zod 4's
    // plain .optional() would accept and silently treat as an omitted edge.
    left: z.literal(true).exactOptional(),
    top: z.literal(true).exactOptional(),
    right: z.literal(true).exactOptional(),
    bottom: z.literal(true).exactOptional(),
  })
  .refine(
    (value) => Object.values(value).some((selected) => selected === true),
    'At least one edge is required',
  )
const trim = z.union([z.literal(true), trimEdges])
const resize = z
  .strictObject({
    width: dimension.optional(),
    height: dimension.optional(),
    scale: z.number().positive().finite().optional(),
    fit: z.enum(['stretch', 'contain', 'cover', 'inside', 'outside']).optional(),
    position: position.optional(),
  })
  .refine(
    (value) =>
      value.scale !== undefined
        ? value.width === undefined && value.height === undefined
        : value.width !== undefined || value.height !== undefined,
    'Provide scale or dimensions',
  )
const padding = z.union([
  measure,
  z
    .strictObject({
      left: measure.optional(),
      right: measure.optional(),
      top: measure.optional(),
      bottom: measure.optional(),
    })
    .refine((value) => Object.values(value).some((v) => v !== undefined), 'At least one edge is required'),
])

export const editSchema = z.union([
  z.strictObject({ crop: z.union([cropRect, cropEdges]) }),
  z.strictObject({ resize }),
  z.strictObject({
    canvas: z.strictObject({ width: dimension, height: dimension, position: position.optional() }),
  }),
  z.strictObject({ trim }),
  z.strictObject({ padding }),
  z.strictObject({ rotate: z.union([z.literal(90), z.literal(180), z.literal(270)]) }),
  z.strictObject({ flip: z.enum(['horizontal', 'vertical']) }),
  z.strictObject({ background: z.string().regex(/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/) }),
  z.strictObject({ opacity: z.number().min(0).max(1) }),
  z.strictObject({
    split: z
      .strictObject({
        rows: z.number().int().positive().max(256).optional(),
        columns: z.number().int().positive().max(256).optional(),
      })
      .refine((v) => v.rows !== undefined || v.columns !== undefined, 'Provide rows or columns'),
  }),
])

export type Edit = z.infer<typeof editSchema>
export { pixelsPerMetre, densityIssue, densityIssues, checkPixelResolution, type Density, type PixelResolution, type PixelsPerMetre, type PngEncodeOptions } from './resolution.js'
