import type { LayerRef, PlannedTarget, Rect, RenderAction } from '@photoshop-pipeline/core'
import type { Raster } from '@photoshop-pipeline/image'

/** An isolated target, addressed relative to the document bound by the caller. */
export interface RenderRequest {
  readonly inside: readonly LayerRef[]
  readonly layer: LayerRef
  readonly source: 'layer' | 'smartObjectCanvas'
  readonly area: Readonly<Rect>
  readonly prepare: readonly RenderAction[]
  /** #5: the isolated target colour space, present only when colour is enabled. */
  readonly color?: { readonly target: 'srgb' }
}

/** The raster may carry the receipt bound to these exact pixels. */
export interface RenderedRaster extends Raster {
  readonly colorEvidence?: unknown
}

export interface Renderer {
  /** Apply preparation for this call only and return straight RGBA8 at the exact requested frame. */
  readonly render: (request: RenderRequest) => Raster | RenderedRaster | Promise<Raster | RenderedRaster>
}

export function createRenderer(implementation: Renderer): Renderer {
  if (typeof implementation?.render !== 'function') throw new TypeError('Expected a render method')
  return implementation
}

export function renderRequest(
  { inside, layer, source, area, prepare }: PlannedTarget,
  color?: { readonly target: 'srgb' },
): RenderRequest {
  // Only small, transferable values cross this boundary. Host mutations cannot change the plan.
  return structuredClone({ inside, layer, source, area, prepare, ...(color ? { color } : {}) })
}
